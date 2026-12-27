import { createHash } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import { join, posix } from 'node:path';
import { envImageBuildArgs, envImageTag } from '@sbuild/targets';
import type { GuardMount } from './docker-args.js';
import { DockerUnavailableError, type DockerPort } from './docker.js';

export type ImageErrorCode = 'GUARD_MISSING' | 'GUARD_ARCH' | 'GUARD_MODE' | 'HELPER_BUILD' | 'ENV_BUILD' | 'ENV_INSPECT' | 'ENV_VOLUME';

export class ImageError extends Error {
  constructor(readonly code: ImageErrorCode) {
    super(code);
    this.name = 'ImageError';
  }
}

const isObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);

const sha12 = (...parts: (string | Buffer)[]) => {
  const h = createHash('sha256');
  for (const p of parts) h.update(p);
  return h.digest('hex').slice(0, 12);
};

/**
 * sbuild-helper:<CLI version>-<sha256(helper.mjs ‖ Dockerfile) 12>. A changed helper gets a new tag,
 * so a stale helper image is never reused (Global Constraints "버전").
 */
export async function helperImageTag(helperDir: string, version: string): Promise<string> {
  const [js, dockerfile] = await Promise.all([readFile(join(helperDir, 'helper.mjs')), readFile(join(helperDir, 'Dockerfile'))]);
  return `sbuild-helper:${version}-${sha12(js, dockerfile)}`;
}

export async function imageId(docker: DockerPort, tag: string, signal?: AbortSignal): Promise<string | undefined> {
  const r = await docker.run(['image', 'inspect', '--format', '{{.Id}}', tag], undefined, undefined, signal);
  return r.code === 0 && r.stdout.trim() !== '' ? r.stdout.trim() : undefined;
}

/**
 * Builds the helper image from dist/helper when its tag is missing; returns the tag. The first build
 * pulls the helper's base image, so `screen` is told why the CLI is quiet for a while. An aborted
 * `signal` ends the build and rejects with its reason, here and in `ensureEnvImage`.
 */
export async function ensureHelperImage(
  docker: DockerPort,
  helperDir: string,
  version: string,
  screen?: NodeJS.WritableStream,
  signal?: AbortSignal,
): Promise<string> {
  const tag = await helperImageTag(helperDir, version);
  if ((await imageId(docker, tag, signal)) === undefined) {
    screen?.write('도우미 이미지를 만듭니다(이 CLI 판에서 한 번).\n');
    const r = await docker.run(['build', '-t', tag, '--label', 'io.sbuild=1', helperDir], undefined, undefined, signal);
    if (r.code !== 0) throw new ImageError('HELPER_BUILD');
  }
  return tag;
}

/**
 * What makes a rebuild one: from its build cache docker would give back the same layers, and it may take a base it
 * already has by its tag without asking the registry whether the tag moved.
 */
const REBUILD = ['--no-cache', '--pull'];

/** A path as Docker compares it with a container's mounts (Go's filepath.Clean, which also drops a trailing slash). */
const cleanPath = (path: string) => posix.normalize(path).replace(/(?<=.)\/$/, '');

/**
 * Refuses the image `id` when it declares a volume at a path that is not one of `mounted`, itself or
 * inherited from its base. Docker would make a disk volume there that a container can write to, also
 * under --read-only. A mount at exactly that path takes its place; one above it does not. An answer
 * that does not say which volumes there are is refused as well.
 */
async function checkVolumes(docker: DockerPort, id: string, mounted: readonly string[], signal?: AbortSignal): Promise<void> {
  const r = await docker.run(['image', 'inspect', '--format', '{{json .Config}}', id], undefined, undefined, signal);
  if (r.code !== 0) throw new ImageError('ENV_INSPECT');
  let config: unknown;
  try {
    config = JSON.parse(r.stdout);
  } catch {
    throw new ImageError('ENV_INSPECT');
  }
  if (!isObject(config)) throw new ImageError('ENV_INSPECT');
  // Docker leaves Volumes out, or null, when the image declares none.
  const volumes = config.Volumes ?? {};
  if (!isObject(volumes)) throw new ImageError('ENV_INSPECT');
  if (!Object.keys(volumes).every((path) => mounted.includes(cleanPath(path)))) throw new ImageError('ENV_VOLUME');
}

/**
 * The build or run environment image for `dockerfile`, built from stdin with no context when its
 * tag is missing or `rebuild` asks. Returns the image ID, once the image is known to declare no volume
 * outside `mounted`, the paths its container mounts (docker-args.ts). docker build's output goes to
 * `screen` as it arrives (design 5.10: it may quote the Dockerfile, which is allowed on screen and
 * nowhere else), so pulling a base image for the first time shows its progress.
 */
export async function ensureEnvImage(
  docker: DockerPort,
  projectId: string,
  dockerfile: string,
  mounted: readonly string[],
  rebuild: boolean,
  screen: NodeJS.WritableStream,
  signal?: AbortSignal,
): Promise<string> {
  const tag = envImageTag(projectId, dockerfile);
  let id = rebuild ? undefined : await imageId(docker, tag, signal);
  if (id === undefined) {
    screen.write('환경 이미지를 만듭니다. 베이스 이미지를 처음 받을 때는 몇 분 걸릴 수 있습니다.\n');
    const [build, ...rest] = envImageBuildArgs(tag, projectId);
    const r = await docker.run([build!, ...(rebuild ? REBUILD : []), ...rest], dockerfile, screen, signal);
    if (r.code !== 0) throw new ImageError('ENV_BUILD');
    id = await imageId(docker, tag, signal);
    if (id === undefined) throw new ImageError('ENV_BUILD');
  }
  await checkVolumes(docker, id, mounted, signal);
  return id;
}

const ARCH: Record<string, 'amd64' | 'arm64'> = { x86_64: 'amd64', amd64: 'amd64', aarch64: 'arm64', arm64: 'arm64' };

/** The guard to bind, for the architecture `docker info` reports. A docker that does not answer is DockerUnavailableError. */
export async function guardMountFor(docker: DockerPort, guardDir: string): Promise<GuardMount> {
  const info = await docker.run(['info', '--format', '{{.Architecture}}']);
  if (info.code !== 0 || info.stdout.trim() === '') throw new DockerUnavailableError();
  return { kind: 'bind', source: await guardBinary(guardDir, info.stdout) };
}

/** The guard binary for the docker host's architecture (`docker info`), from dist/guard. */
export async function guardBinary(guardDir: string, dockerArch: string): Promise<string> {
  const arch = ARCH[dockerArch.trim()];
  if (arch === undefined) throw new ImageError('GUARD_ARCH');
  const path = join(guardDir, `sbuild-guard-linux-${arch}`);
  const st = await stat(path).catch(() => undefined);
  if (!st?.isFile()) throw new ImageError('GUARD_MISSING');
  // A Linux host bind-mounts the guard as the containers' entrypoint, run by a user that is neither its
  // owner nor in its group and has no capabilities: without the execute bit for others every container
  // exits 126. Docker Desktop on Windows shows host files as 0777.
  if (process.platform !== 'win32' && (st.mode & 0o001) === 0) throw new ImageError('GUARD_MODE');
  return path;
}
