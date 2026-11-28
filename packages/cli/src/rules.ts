// Rules for values that reach a container. The schrodinger.yml parser (targets.ts) applies them with
// key paths in its errors; the helper applies them again to what the CLI hands it. No imports, so
// the helper bundle stays free of the YAML parser.

/** A leading hyphen would read as a CLI option. */
export const TARGET_NAME = /^[a-z0-9][a-z0-9-]{0,31}$/;

export const LIMITS = {
  commandArgs: 256,
  argLength: 4096,
  artifacts: 64,
  mounts: 32,
  ports: 16,
  env: 64,
} as const;

const ENV_KEY = /^[A-Za-z_][A-Za-z0-9_]*$/;
// Mount paths become docker mount specs, where ',', ':' and '=' separate options.
const MOUNT_SEGMENT = /^[A-Za-z0-9._+@-]+$/;
/** Where docker-args mounts the guard: the binary at `<dir>/sbuild-guard`, or a volume at `<dir>`. */
export const GUARD_DIR = '/.sbuild';
// What every build or app container already mounts (design 5.8): the volumes and the guard's folder,
// which also take nothing below them, and the default tmpfs mounts. Docker refuses a second mount
// at a target it already has, so the container would never start.
const VOLUMES = ['/work', '/app', GUARD_DIR];
const DEFAULT_TMPFS = new Set(['/tmp', '/root']);

/** 1–4096 characters and no NUL: an argv cannot carry one, and spawn's refusal would quote the value. */
export function isCommandArg(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= LIMITS.argLength && !value.includes('\0');
}

export function isPort(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= 65535;
}

/** SBUILD_ is the CLI's own namespace, as for M2's custom images. */
export function isEnvKey(key: string): boolean {
  return ENV_KEY.test(key) && !key.startsWith('SBUILD_');
}

export function isEnvValue(value: unknown): value is string {
  return typeof value === 'string' && !value.includes('\0');
}

/** An absolute path a cache or tmpfs may be mounted at. */
export function isMountPath(path: unknown): path is string {
  if (typeof path !== 'string' || !path.startsWith('/')) return false;
  // MOUNT_SEGMENT needs one character, so '/', '//' and a trailing '/' fail here.
  const segments = path.slice(1).split('/');
  if (!segments.every((s) => s !== '.' && s !== '..' && MOUNT_SEGMENT.test(s))) return false;
  if (DEFAULT_TMPFS.has(path)) return false;
  return !VOLUMES.some((v) => path === v || path.startsWith(`${v}/`));
}
