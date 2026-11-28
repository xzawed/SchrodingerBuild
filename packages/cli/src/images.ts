import { createHash } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { envImageBuildArgs, type GuardMount } from './docker-args.js';
import { DockerUnavailableError, type DockerPort } from './docker.js';

export type ImageErrorCode = 'GUARD_MISSING' | 'GUARD_ARCH' | 'GUARD_MODE' | 'HELPER_BUILD' | 'ENV_BUILD';

export class ImageError extends Error {
  constructor(readonly code: ImageErrorCode) {
    super(code);
    this.name = 'ImageError';
  }
}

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

export async function imageId(docker: DockerPort, tag: string): Promise<string | undefined> {
  const r = await docker.run(['image', 'inspect', '--format', '{{.Id}}', tag]);
  return r.code === 0 && r.stdout.trim() !== '' ? r.stdout.trim() : undefined;
}

/**
 * Builds the helper image from dist/helper when its tag is missing; returns the tag. The first build
 * pulls the helper's base image, so `screen` is told why the CLI is quiet for a while.
 */
export async function ensureHelperImage(docker: DockerPort, helperDir: string, version: string, screen?: NodeJS.WritableStream): Promise<string> {
  const tag = await helperImageTag(helperDir, version);
  if ((await imageId(docker, tag)) === undefined) {
    screen?.write('도우미 이미지를 만듭니다(이 CLI 판에서 한 번).\n');
    const r = await docker.run(['build', '-t', tag, '--label', 'io.sbuild=1', helperDir]);
    if (r.code !== 0) throw new ImageError('HELPER_BUILD');
  }
  return tag;
}

/** sbuild-env-<project 8>:<sha256(Dockerfile) 12>: the same Dockerfile of one project builds once. */
export function envImageTag(projectId: string, dockerfile: string): string {
  return `sbuild-env-${projectId.slice(0, 8)}:${sha12(dockerfile)}`;
}

/**
 * The build or run environment image for `dockerfile`, built from stdin with no context when its
 * tag is missing or `rebuild` asks. Returns the image ID. docker build's output goes to `screen` as
 * it arrives (design 5.10: it may quote the Dockerfile, which is allowed on screen and nowhere else),
 * so pulling a base image for the first time shows its progress.
 */
export async function ensureEnvImage(
  docker: DockerPort,
  projectId: string,
  dockerfile: string,
  rebuild: boolean,
  screen: NodeJS.WritableStream,
): Promise<string> {
  const tag = envImageTag(projectId, dockerfile);
  const existing = rebuild ? undefined : await imageId(docker, tag);
  if (existing !== undefined) return existing;
  screen.write('환경 이미지를 만듭니다. 베이스 이미지를 처음 받을 때는 몇 분 걸릴 수 있습니다.\n');
  const r = await docker.run(envImageBuildArgs(tag, projectId), dockerfile, screen);
  if (r.code !== 0) throw new ImageError('ENV_BUILD');
  const id = await imageId(docker, tag);
  if (id === undefined) throw new ImageError('ENV_BUILD');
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
