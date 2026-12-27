import { createHash } from 'node:crypto';
import { isIP } from 'node:net';
import { isAbsolute } from 'node:path';
import { GUARD_DIR, isCommandArg, isEnvKey, isEnvValue, isMountPath, isPort, LIMITS } from '@sbuild/targets';
import { HELPER_PATHS } from './helper/paths.js';
import { GUARD_DEADLINE_S, GUARD_GRACE_S } from './timing.js';

// The only place container arguments are made (design 5.8), as M2's runArgs is for the editor.
// Names and labels come from JobIds alone: no target name, path or value reaches them (L14).
// Keys never pass through here; they go to the helper's stdin.

export interface JobIds {
  /** 12 lowercase hex. */
  job: string;
  projectId: string;
  /** Unix seconds: when the job started, or, for `tmpfsVolumeCreateArgs`, when the volume is made. */
  createdAtSec: number;
}

/** The guard binary: a host file bound read-only, or a volume that holds it. */
export type GuardMount = { kind: 'bind'; source: string } | { kind: 'volume'; source: string };

export const DEFAULT_PORT_BIND = '127.0.0.1';
// @sbuild/targets (rules.ts) owns GUARD_DIR, so isMountPath keeps every other mount off the guard's target.
export const GUARD_PATH = `${GUARD_DIR}/sbuild-guard`;
const WORK_SRC = `${HELPER_PATHS.work}/src`;
/** Where the docker client reads the app's env file: the descriptor `DockerPort.spawn` gives it. */
const ENV_FILE_PATH = '/dev/fd/3';
/** docker's env file reader (Go's bufio.Scanner) refuses a longer line, its line break counted. */
const MAX_ENV_FILE_LINE = 64 * 1024;
/** Every build and app container gets a tmpfs at these. */
const DEFAULT_TMPFS = ['/tmp', '/root'];

const JOB = /^[0-9a-f]{12}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
// Docker volume and network names.
const DOCKER_NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;

/**
 * The seccomp profile's name in the CLI's dist folder. esbuild.mjs writes it from scripts/lib/seccomp.mjs: Docker's
 * default profile, except that no process may change RLIMIT_CORE.
 */
export const SECCOMP_FILE = 'seccomp.json';

// The flags every container gets: removed on exit, read-only root, no privilege gain, no log files
// (a compile error quotes source lines), no health check of the image's (Docker keeps what it prints in the
// container's state, whatever the log driver is), no capabilities, and no core dumps. WSL pipes a crashing
// process's memory to %TEMP%\wsl-crashes on the host and the kernel ignores a core limit of 0 for a pipe; a limit
// of exactly 1 makes it drop the dump (M5-B2 e2e). Without CAP_SYS_RESOURCE nothing in the container can raise it
// again, and the seccomp profile keeps anything from lowering it to 0 (seccomp plan Task 3). Docker refuses to start
// a container whose profile file it cannot open, so a missing profile never means an unfiltered container.
function common(seccompProfile: string): string[] {
  return [
    '--rm', '-i', '--read-only', '--security-opt', 'no-new-privileges', '--security-opt', `seccomp=${seccompProfile}`,
    '--log-driver', 'none', '--no-healthcheck', '--cap-drop', 'ALL', '--ulimit', 'core=1',
  ];
}

const invalid = (what: string) => new TypeError(`invalid ${what}`);

function checkIds(ids: JobIds): void {
  if (!JOB.test(ids.job) || !UUID.test(ids.projectId) || !Number.isSafeInteger(ids.createdAtSec) || ids.createdAtSec < 0) {
    throw invalid('job ids');
  }
}

function checkImage(image: string): void {
  if (typeof image !== 'string' || image === '' || image.startsWith('-') || /\s/.test(image)) throw invalid('image');
}

function checkName(name: string, what: string): void {
  if (typeof name !== 'string' || !DOCKER_NAME.test(name)) throw invalid(what);
}

function checkHostPath(path: string | undefined, what: string): asserts path is string {
  if (typeof path !== 'string' || path === '' || path.includes('\0')) throw invalid(what);
}

/** Absolute only, so no value Docker reads as a keyword (`unconfined`) can get through. */
function checkSeccompProfile(path: string): void {
  checkHostPath(path, 'seccompProfile');
  if (!isAbsolute(path)) throw invalid('seccompProfile');
}

function checkCommand(command: string[]): void {
  if (!Array.isArray(command) || command.length === 0 || command.length > LIMITS.commandArgs || !command.every(isCommandArg)) {
    throw invalid('command');
  }
}

/** Mount targets must be valid and distinct: docker refuses a repeated mount point. */
function checkTargets(targets: string[], what: string): void {
  if (!targets.every(isMountPath) || new Set(targets).size !== targets.length) throw invalid(what);
}

/** Docker reads a `--mount` value as one CSV record, so a field with a comma or a quote is quoted. */
function mountSpec(fields: [string, string?][]): string {
  return fields
    .map(([key, value]) => (value === undefined ? key : `${key}=${value}`))
    .map((field) => (/[",\r\n]/.test(field) ? `"${field.replaceAll('"', '""')}"` : field))
    .join(',');
}

function labels(ids: JobIds, kind: 'build' | 'run'): string[] {
  return ['io.sbuild=1', `io.sbuild.project=${ids.projectId}`, `io.sbuild.kind=${kind}`, `io.sbuild.job=${ids.job}`].flatMap((l) => [
    '--label',
    l,
  ]);
}

// Docker mounts a tmpfs noexec by default (measured); builds run tools from /tmp and /root.
function tmpfs(paths: string[]): string[] {
  return paths.flatMap((path) => ['--tmpfs', `${path}:exec`]);
}

function guardMount(guard: GuardMount): string[] {
  if (guard.kind === 'bind') {
    checkHostPath(guard.source, 'guard');
    return ['--mount', mountSpec([['type', 'bind'], ['source', guard.source], ['target', GUARD_PATH], ['readonly']])];
  }
  checkName(guard.source, 'guard');
  return ['--mount', mountSpec([['type', 'volume'], ['source', guard.source], ['target', GUARD_DIR], ['readonly']])];
}

/** The guard is the entrypoint under --init; the command runs as its child after `--`. */
function guarded(image: string, command: string[]): string[] {
  return ['--entrypoint', GUARD_PATH, image, '-deadline', `${GUARD_DEADLINE_S}s`, '-grace', `${GUARD_GRACE_S}s`, '--', ...command];
}

export function tmpfsVolumeCreateArgs(name: string, ids: JobIds, kind: 'build' | 'run', bytes: number): string[] {
  checkIds(ids);
  if (!name.startsWith('sbuild-')) throw invalid('volume');
  checkName(name, 'volume');
  if (!Number.isSafeInteger(bytes) || bytes <= 0) throw invalid('size');
  return [
    'volume',
    'create',
    '--driver',
    'local',
    '--opt',
    'type=tmpfs',
    '--opt',
    'device=tmpfs',
    '--opt',
    `o=size=${bytes},mode=0755`,
    ...labels(ids, kind),
    '--label',
    `io.sbuild.created=${ids.createdAtSec}`,
    name,
  ];
}

/** sbuild-cache-<project 8>-<sha256(path) 12>: the next build of the project at the same path reuses it. */
export function cacheVolumeName(projectId: string, path: string): string {
  if (!UUID.test(projectId) || !isMountPath(path)) throw invalid('cache');
  return `sbuild-cache-${projectId.slice(0, 8)}-${createHash('sha256').update(path).digest('hex').slice(0, 12)}`;
}

export function helperRunArgs(p: {
  ids: JobIds;
  mode: 'build' | 'unseal' | 'test';
  image: string;
  volume: string;
  cipherDir?: string;
  sealedDir?: string;
  bundleDir?: string;
  /** `sbuild test`: the output folder's real path, which the helper writes the reports folder into. */
  reportsDir?: string;
  seccompProfile: string;
}): string[] {
  checkIds(p.ids);
  checkImage(p.image);
  checkSeccompProfile(p.seccompProfile);
  checkName(p.volume, 'volume');
  const mounts: string[] = [];
  if (p.mode === 'build') {
    checkHostPath(p.cipherDir, 'cipherDir');
    checkHostPath(p.sealedDir, 'sealedDir');
    mounts.push(
      mountSpec([['type', 'volume'], ['source', p.volume], ['target', HELPER_PATHS.work]]),
      mountSpec([['type', 'bind'], ['source', p.cipherDir], ['target', HELPER_PATHS.cipher], ['readonly']]),
      mountSpec([['type', 'bind'], ['source', p.sealedDir], ['target', HELPER_PATHS.sealed]]),
    );
  } else if (p.mode === 'test') {
    checkHostPath(p.cipherDir, 'cipherDir');
    checkHostPath(p.reportsDir, 'reportsDir');
    mounts.push(
      mountSpec([['type', 'volume'], ['source', p.volume], ['target', HELPER_PATHS.work]]),
      mountSpec([['type', 'bind'], ['source', p.cipherDir], ['target', HELPER_PATHS.cipher], ['readonly']]),
      mountSpec([['type', 'bind'], ['source', p.reportsDir], ['target', HELPER_PATHS.reports]]),
    );
  } else {
    checkHostPath(p.bundleDir, 'bundleDir');
    // The bundle's folder, not the file: Docker Desktop turns a missing file source into a folder (S4).
    mounts.push(
      mountSpec([['type', 'volume'], ['source', p.volume], ['target', HELPER_PATHS.app]]),
      mountSpec([['type', 'bind'], ['source', p.bundleDir], ['target', HELPER_PATHS.bundleDir], ['readonly']]),
    );
  }
  return [
    'run',
    ...common(p.seccompProfile),
    '--cap-add',
    'DAC_OVERRIDE',
    // Only the test helper hands what it writes to the host user (M12 design 5.4).
    ...(p.mode === 'test' ? ['--cap-add', 'CHOWN'] : []),
    '--network',
    'none',
    '--tmpfs',
    '/tmp',
    '--name',
    `sbuild-helper-${p.ids.job}`,
    // A test uses a build volume and the build cleanup rules (M12 design 5.3 step 5).
    ...labels(p.ids, p.mode === 'unseal' ? 'run' : 'build'),
    ...mounts.flatMap((m) => ['--mount', m]),
    p.image,
  ];
}

/**
 * The paths a build or test container has mounts of its own at, for `ensureEnvImage`: a volume its image declares
 * at any other path would be a disk volume. The guard's folder is not among them: only the binary in it is bound.
 */
export function buildMountPaths(p: { caches: readonly { path: string }[]; writable: readonly string[] }): string[] {
  return [HELPER_PATHS.work, ...DEFAULT_TMPFS, ...p.writable, ...p.caches.map((c) => c.path)];
}

/** The same for an app container. */
export function appMountPaths(p: { writable: readonly string[]; dataVolumes: readonly { target: string }[] }): string[] {
  return [HELPER_PATHS.app, ...DEFAULT_TMPFS, ...p.writable, ...p.dataVolumes.map((v) => v.target)];
}

export function buildRunArgs(p: {
  ids: JobIds;
  image: string;
  volume: string;
  workdir: string;
  caches: { volume: string; path: string }[];
  writable: string[];
  network: boolean;
  guard: GuardMount;
  command: string[];
  seccompProfile: string;
}): string[] {
  checkIds(p.ids);
  checkImage(p.image);
  checkSeccompProfile(p.seccompProfile);
  checkName(p.volume, 'volume');
  checkCommand(p.command);
  if ((p.workdir !== WORK_SRC && !p.workdir.startsWith(`${WORK_SRC}/`)) || p.workdir.split('/').some((s) => s === '..' || s === '.')) {
    throw invalid('workdir');
  }
  for (const cache of p.caches) checkName(cache.volume, 'cache');
  checkTargets([...p.writable, ...p.caches.map((c) => c.path)], 'mounts');
  const caches = p.caches.flatMap((c) => [
    '--mount',
    mountSpec([
      ['type', 'volume'],
      ['source', c.volume],
      ['target', c.path],
      // Docker creates a cache volume on first use; these labels make it this project's.
      ['volume-label', 'io.sbuild=1'],
      ['volume-label', `io.sbuild.project=${p.ids.projectId}`],
      ['volume-label', 'io.sbuild.kind=cache'],
    ]),
  ]);
  return [
    'run',
    ...common(p.seccompProfile),
    ...(p.network ? [] : ['--network', 'none']),
    '--init',
    '--name',
    `sbuild-build-${p.ids.job}`,
    ...labels(p.ids, 'build'),
    '--mount',
    mountSpec([['type', 'volume'], ['source', p.volume], ['target', HELPER_PATHS.work]]),
    ...tmpfs([...DEFAULT_TMPFS, ...p.writable]),
    ...caches,
    ...guardMount(p.guard),
    '--workdir',
    p.workdir,
    ...guarded(p.image, p.command),
  ];
}

const isEnv = (env: Record<string, string>) => Object.entries(env).every(([k, v]) => isEnvKey(k) && isEnvValue(v));

/**
 * Whether docker reads `line` back unchanged (docker/cli pkg/kvfile): it cuts at every \n, drops a \r before
 * it, and takes the rest as it is, with no quotes or escapes. It also trims white space before a key, skips a
 * line that starts with # and refuses a key with a space in it, but isEnvKey lets no such key come this far.
 */
function fitsEnvFile(line: string): boolean {
  return !line.includes('\n') && !line.endsWith('\r') && Buffer.byteLength(line, 'utf8') < MAX_ENV_FILE_LINE;
}

/**
 * How each variable of the app reaches docker. Of one key, -e wins over --env-file, and that over the
 * bundle's run.env. On Linux and macOS any account of the machine can read the arguments of the docker
 * client for as long as the app runs, so the values of the bundle and of --env-file go to `envFile`, the text
 * of a docker env file. `env` is what `--env` carries: the values of -e, which are on sbuild's own command
 * line too, and any that docker could not read back from a file. On Windows that is every value.
 */
export function appEnv(
  p: { bundle: Record<string, string>; files: Record<string, string>; flags: Record<string, string> },
  platform: NodeJS.Platform,
): { env: Record<string, string>; envFile?: string } {
  if (![p.bundle, p.files, p.flags].every(isEnv)) throw invalid('env');
  const given = Object.entries({ ...p.bundle, ...p.files, ...p.flags });
  const inFile = given.filter(([key, value]) => platform !== 'win32' && !Object.hasOwn(p.flags, key) && fitsEnvFile(`${key}=${value}`));
  const env = Object.fromEntries(given.filter((entry) => !inFile.includes(entry)));
  return inFile.length === 0 ? { env } : { env, envFile: inFile.map(([key, value]) => `${key}=${value}\n`).join('') };
}

export function appRunArgs(p: {
  ids: JobIds;
  image: string;
  volume: string;
  ports: { host: number; container: number; bind: string }[];
  env: Record<string, string>;
  /** Whether the docker client also gets an env file (`appEnv`). */
  envFile?: boolean;
  writable: string[];
  networks: string[];
  dataVolumes: { source: string; target: string }[];
  guard: GuardMount;
  command: string[];
  seccompProfile: string;
}): string[] {
  checkIds(p.ids);
  checkImage(p.image);
  checkSeccompProfile(p.seccompProfile);
  checkName(p.volume, 'volume');
  checkCommand(p.command);
  for (const port of p.ports) {
    if (!isPort(port.host) || !isPort(port.container) || isIP(port.bind) === 0) throw invalid('port');
  }
  if (!isEnv(p.env)) throw invalid('env');
  for (const network of p.networks) {
    checkName(network, 'network');
    // host would share the machine's network and bypass the 127.0.0.1 ports; none has no network at all.
    if (['host', 'none'].includes(network.toLowerCase())) throw invalid('network');
  }
  for (const v of p.dataVolumes) checkName(v.source, 'data volume');
  checkTargets([...p.writable, ...p.dataVolumes.map((v) => v.target)], 'mounts');
  return [
    'run',
    ...common(p.seccompProfile),
    ...p.networks.flatMap((n) => ['--network', n]),
    '--init',
    '--name',
    `sbuild-app-${p.ids.job}`,
    ...labels(p.ids, 'run'),
    '--mount',
    mountSpec([['type', 'volume'], ['source', p.volume], ['target', HELPER_PATHS.app], ['readonly']]),
    ...tmpfs([...DEFAULT_TMPFS, ...p.writable]),
    ...p.dataVolumes.flatMap((v) => ['--mount', mountSpec([['type', 'volume'], ['source', v.source], ['target', v.target]])]),
    ...p.ports.flatMap((x) => ['--publish', `${isIP(x.bind) === 6 ? `[${x.bind}]` : x.bind}:${x.host}:${x.container}`]),
    ...(p.envFile === true ? ['--env-file', ENV_FILE_PATH] : []),
    ...Object.entries(p.env).flatMap(([k, v]) => ['--env', `${k}=${v}`]),
    ...guardMount(p.guard),
    '--workdir',
    HELPER_PATHS.app,
    ...guarded(p.image, p.command),
  ];
}
