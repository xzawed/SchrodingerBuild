// The editor container of a target (M13 design 5.4–5.6): the env image's build arguments, the overlay that makes it
// an editor container, and the probe that checks it before it runs. Pure: docker.ts runs them. No value from
// schrodinger.yml or the Dockerfile reaches an argument, a label or a log.

import { createHash, randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { isBuiltinDevImage, type BuiltinDevImage } from '@sbuild/ext-protocol';
import { envImageBuildArgs } from '@sbuild/targets';
import { FIXED_EXEC_ENV, checkSeccompProfile, isImageId, proxyBuildArgs } from './container.js';
import { isCloneId, isProjectId } from './repo.js';

/** Building the env image can be long the first time its base is pulled (design 5.3). */
export const TARGET_ENV_BUILD_TIMEOUT_MS = 30 * 60_000;
export const OVERLAY_BUILD_TIMEOUT_MS = 10 * 60_000;
export const PROBE_TIMEOUT_MS = 60_000;

/** `envImageBuildArgs` with the proxy build args just before its `-` (design 5.4, A3): tag and labels as the CLI's. */
export function targetEnvBuildArgs(tag: string, projectId: string, proxy?: string): string[] {
  const args = envImageBuildArgs(tag, projectId);
  const dash = args.lastIndexOf('-');
  return [...args.slice(0, dash), ...proxyBuildArgs(proxy), ...args.slice(dash)];
}

function checkProject(projectId: string): string {
  if (typeof projectId !== 'string' || !isProjectId(projectId)) throw new TypeError('invalid project');
  return projectId;
}

/**
 * A fresh name for the checked env image, only for one overlay build (design 5.5, [M13 스파이크]): `<tag>@<Id>` does
 * not resolve in the classic image store. Random, so two windows never remove each other's pin.
 */
export function overlayPinTag(projectId: string): string {
  return `sbuild-envpin-${checkProject(projectId).slice(0, 8)}:${randomBytes(8).toString('hex')}`;
}

const PIN_TAG = /^sbuild-envpin-[0-9a-f]{8}:[0-9a-f]{16}$/;
export const OVERLAY_TAG = /^sbuild-devenv-[0-9a-f]{8}:[0-9a-f]{12}$/;

/** The overlay's recipe, in a fixed order. The static tini's checksums are in its Dockerfile, so this covers them. */
export const OVERLAY_RECIPE = ['dev-target/Dockerfile', 'dev-target/sbuild-path.sh', 'common/sbuild-watch'] as const;

export async function overlayRecipeHash(imagesDir: string): Promise<string> {
  const hash = createHash('sha256');
  for (const name of OVERLAY_RECIPE) {
    const bytes = await readFile(join(imagesDir, ...name.split('/')));
    hash.update(`${name}\0${bytes.length}\0`).update(bytes);
  }
  return hash.digest('hex');
}

/**
 * `sbuild-devenv-<project 8>:<12 hex>` over the checked env image's ID, the language and the recipe: a rebuilt env
 * image, another language or a changed watch makes a new overlay.
 */
export function overlayTag(projectId: string, baseRef: string, lang: BuiltinDevImage, recipeHash: string): string {
  if (!isImageId(baseRef)) throw new TypeError('invalid image');
  if (!isBuiltinDevImage(lang)) throw new TypeError('invalid language');
  if (!/^[0-9a-f]{64}$/.test(recipeHash)) throw new TypeError('invalid recipe');
  const sum = createHash('sha256').update(`${baseRef}\0${lang}\0${recipeHash}`).digest('hex');
  return `sbuild-devenv-${checkProject(projectId).slice(0, 8)}:${sum.slice(0, 12)}`;
}

/** `docker build` of the overlay with `images/` as context; only the pin names the user's image. */
export function overlayBuildArgs(p: {
  tag: string;
  projectId: string;
  pin: string;
  lang: BuiltinDevImage;
  imagesDir: string;
  proxy?: string;
}): string[] {
  if (!OVERLAY_TAG.test(p.tag) || !PIN_TAG.test(p.pin)) throw new TypeError('invalid image');
  if (!isBuiltinDevImage(p.lang)) throw new TypeError('invalid language');
  return [
    'build',
    ...proxyBuildArgs(p.proxy),
    '-t',
    p.tag,
    '--label',
    'io.sbuild=1',
    '--label',
    `io.sbuild.project=${checkProject(p.projectId)}`,
    '--label',
    'io.sbuild.kind=devenv',
    '--build-arg',
    `BASE_IMAGE=${p.pin}`,
    '--build-arg',
    `DEV_LANG=${p.lang}`,
    '-f',
    join(p.imagesDir, 'dev-target', 'Dockerfile'),
    p.imagesDir,
  ];
}

// ---- probe (design 5.6) ----------------------------------------------------------------------------------------

/** Found on the fixed PATH with `command -v`: the sbuild scripts' tools, then the editor servers' install scripts'. */
const COMMAND_TOOLS = [
  'ls', 'cat', 'date', 'tr', 'cut', 'rm', 'mkdir', 'touch',
  'bash', 'base64', 'flock', 'uname', 'nohup', 'chmod', 'dirname', 'sed', 'mktemp', 'cp', 'mv', 'tar', 'gzip',
] as const;

/** The names a `missing` line may carry, in the order the probe writes them (Task 1 S1). */
export const PROBE_TOOLS = ['libstdc++', ...COMMAND_TOOLS, 'stat', 'grep', 'sleep', 'timeout', 'head'] as const;
export type ProbeTool = (typeof PROBE_TOOLS)[number];

/** The editor servers' floor (VS Code remote: glibc 2.28). */
export const GLIBC_MIN: readonly [number, number] = [2, 28];

/**
 * Fixed; the paths come on stdin, one per line, and only their index is written. musl is what this shell itself runs on
 * (its maps): a glibc image can have the musl package's loader too. A static shell maps no loader; then that file
 * decides. The loader's `--version` gives the glibc version, never /etc/os-release. `stat`, `grep`, `sleep`, `timeout`
 * and `head` are checked the way the scripts use them. A path is `link` when any of its segments is a link, `hidden`
 * when the image has content there. Nothing here writes a file: the probe has no writable folder.
 */
export const PROBE_SCRIPT = [
  'libc=',
  'if [ -r /proc/$$/maps ]; then',
  '  while IFS= read -r m; do',
  '    case "$m" in */ld-musl-*) libc=musl; break ;; */libc.so.6 | */ld-linux-*.so.* | */ld-[0-9]*.so) libc=glibc; break ;; esac',
  '  done < /proc/$$/maps',
  'fi',
  'if [ -z "$libc" ]; then for f in /lib/ld-musl-*.so.1; do if [ -e "$f" ]; then libc=musl; fi; done; fi',
  'if [ "$libc" = musl ]; then echo musl; else',
  '  v=',
  '  for f in /lib64/ld-linux-*.so.2 /lib/ld-linux-*.so.* /lib/*-linux-gnu*/ld-linux-*.so.* /usr/lib/*-linux-gnu*/ld-linux-*.so.*; do',
  '    if [ ! -e "$f" ]; then continue; fi',
  '    out=$("$f" --version 2>/dev/null) || continue',
  // The text before the first line break: the pattern holds a line break itself.
  '    line=${out%%',
  '*}',
  '    v=${line##*version }',
  '    v=${v%.}',
  '    break',
  '  done',
  '  case "$v" in [0-9]*.[0-9]*) echo "glibc $v" ;; *) echo libc-unknown ;; esac',
  'fi',
  's=0',
  'for f in /lib/libstdc++.so.6 /lib64/libstdc++.so.6 /usr/lib/libstdc++.so.6 /usr/lib64/libstdc++.so.6 /lib/*-linux-gnu*/libstdc++.so.6 /usr/lib/*-linux-gnu*/libstdc++.so.6 /usr/local/lib/libstdc++.so.6 /usr/local/lib64/libstdc++.so.6; do if [ -e "$f" ]; then s=1; fi; done',
  'if [ "$s" = 0 ]; then echo "missing libstdc++"; fi',
  `for t in ${COMMAND_TOOLS.join(' ')}; do command -v "$t" >/dev/null 2>&1 || echo "missing $t"; done`,
  'stat -c %Y / >/dev/null 2>&1 || echo "missing stat"',
  'if [ "$(echo ab | grep -oE b 2>/dev/null)" != b ] || [ -z "$(printf \'a\\0b\\0\' | grep -lz \'^b\' 2>/dev/null)" ]; then echo "missing grep"; fi',
  'sleep 0.2 2>/dev/null || echo "missing sleep"',
  'timeout 1 true 2>/dev/null || echo "missing timeout"',
  'if [ "$(printf \'a\\nb\\n\' | head -n 1 2>/dev/null)" != a ]; then echo "missing head"; fi',
  'n=0',
  'while IFS= read -r p; do',
  '  q=; rest=${p#/}; bad=0',
  '  while [ -n "$rest" ]; do',
  '    c=${rest%%/*}; q="$q/$c"',
  '    if [ -L "$q" ]; then echo "link $n"; bad=1; break; fi',
  '    case "$rest" in */*) rest=${rest#*/};; *) rest=;; esac',
  '  done',
  '  if [ "$bad" = 0 ] && { [ -e "$p" ] || [ -L "$p" ]; }; then',
  '    if [ -d "$p" ]; then',
  '      for e in "$p"/* "$p"/.[!.]* "$p"/..?*; do if [ -e "$e" ] || [ -L "$e" ]; then echo "hidden $n"; break; fi; done',
  '    else echo "hidden $n"; fi',
  '  fi',
  '  n=$((n+1))',
  'done',
  'echo done',
].join('\n');

/** `sbuild-probe-<clone 8>-<6 hex>`: removed with `rm -f` when the probe runs past its limit. */
export function probeName(cloneId: string): string {
  if (typeof cloneId !== 'string' || !isCloneId(cloneId)) throw new TypeError('invalid clone');
  return `sbuild-probe-${cloneId.slice(0, 8)}-${randomBytes(3).toString('hex')}`;
}

const PROBE_NAME = /^sbuild-probe-[0-9a-f]{8}-[0-9a-f]{6}$/;

/**
 * The only place the probe's arguments are made: no mount (a tmpfs would hide the image's own content below it), no
 * network, a read-only root, the editor container's limit on tasks (the image's own `/bin/sh` runs here), the seccomp
 * profile, core size 1, the fixed environment, `/bin/sh` and the fixed script.
 * The paths go on stdin, never here.
 */
export function probeRunArgs(p: { name: string; image: string; projectId: string; seccompProfile: string }): string[] {
  if (!PROBE_NAME.test(p.name)) throw new TypeError('invalid container name');
  if (!isImageId(p.image)) throw new TypeError('invalid image');
  return [
    'run',
    '--rm',
    '-i',
    '--network',
    'none',
    '--read-only',
    '--pids-limit',
    '16384',
    '--ulimit',
    'core=1',
    '--security-opt',
    `seccomp=${checkSeccompProfile(p.seccompProfile)}`,
    '--user',
    '0:0',
    '--entrypoint',
    '/bin/sh',
    ...FIXED_EXEC_ENV,
    '--name',
    p.name,
    '--label',
    'io.sbuild=1',
    '--label',
    `io.sbuild.project=${checkProject(p.projectId)}`,
    p.image,
    '-c',
    PROBE_SCRIPT,
  ];
}

export type ProbeCode =
  | 'no-shell'
  | 'musl'
  | 'glibc-old'
  | 'libc-unknown'
  | `missing:${ProbeTool}`
  | `hidden:${number}`
  | `link:${number}`;

export type ProbeResult = { kind: 'ok' } | { kind: 'stop'; codes: ProbeCode[] } | { kind: 'failed' };

const KNOWN_LINE = /^(?:musl|glibc|libc-unknown|missing|hidden|link|done)(?: |$)/;

/**
 * The probe's exit code and output. Lines that start like a probe line but do not parse fail the probe; other lines
 * (an image's own warnings) are ignored. 126 and 127 mean `/bin/sh` could not start.
 */
export function parseProbe(code: number, stdout: string, pathCount: number): ProbeResult {
  if (code === 126 || code === 127) return { kind: 'stop', codes: ['no-shell'] };
  if (code !== 0) return { kind: 'failed' };
  const codes: ProbeCode[] = [];
  let libc = 0;
  let done = false;
  for (const raw of stdout.split('\n')) {
    const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
    if (!KNOWN_LINE.test(line)) continue;
    if (done) return { kind: 'failed' };
    let m: RegExpExecArray | null;
    if (line === 'done') done = true;
    else if (line === 'musl' || line === 'libc-unknown') {
      libc++;
      codes.push(line);
    } else if ((m = /^glibc (\d{1,4})\.(\d{1,4})(?:\.\d{1,9})?$/.exec(line)) !== null) {
      libc++;
      const [major, minor] = [Number(m[1]), Number(m[2])];
      if (major < GLIBC_MIN[0] || (major === GLIBC_MIN[0] && minor < GLIBC_MIN[1])) codes.push('glibc-old');
    } else if ((m = /^missing (\S+)$/.exec(line)) !== null && (PROBE_TOOLS as readonly string[]).includes(m[1]!)) {
      codes.push(`missing:${m[1] as ProbeTool}`);
    } else if ((m = /^(hidden|link) (\d{1,4})$/.exec(line)) !== null && Number(m[2]) < pathCount) {
      codes.push(`${m[1] as 'hidden' | 'link'}:${Number(m[2])}`);
    } else return { kind: 'failed' };
  }
  if (!done || libc !== 1) return { kind: 'failed' };
  return codes.length === 0 ? { kind: 'ok' } : { kind: 'stop', codes };
}

const CODE_TEXT: Record<'no-shell' | 'musl' | 'glibc-old' | 'libc-unknown', string> = {
  'no-shell': '/bin/sh가 없습니다',
  musl: 'musl(Alpine 등) 이미지는 지원하지 않습니다',
  'glibc-old': `glibc가 ${GLIBC_MIN.join('.')}보다 오래되었습니다`,
  'libc-unknown': 'glibc를 찾지 못했습니다',
};

/** The fixed description of one code of `devTargetUnsupported`; `hidden` and `link` have their own notices. */
export function probeCodeText(code: ProbeCode): string {
  if (Object.hasOwn(CODE_TEXT, code)) return CODE_TEXT[code as keyof typeof CODE_TEXT];
  const tool = /^missing:(.+)$/.exec(code)?.[1];
  if (tool !== undefined && (PROBE_TOOLS as readonly string[]).includes(tool)) return `이미지에 없는 도구: ${tool}`;
  throw new TypeError('invalid probe code');
}

/** The codes of `devTargetUnsupported` as sentences: the missing tools in one, in the probe's order. */
export function unsupportedText(codes: readonly ProbeCode[]): string {
  const missing = codes.filter((c) => c.startsWith('missing:')).map((c) => c.slice('missing:'.length));
  const rest = codes.filter((c) => Object.hasOwn(CODE_TEXT, c)).map(probeCodeText);
  const tools = PROBE_TOOLS.filter((t) => missing.includes(t));
  return [...rest, ...(tools.length === 0 ? [] : [`이미지에 없는 도구: ${tools.join(', ')}`])].map((s) => `${s}.`).join(' ');
}

/** The key position of the probe's path index: the target's `build.caches`, then its `build.writable`. */
export function probeKeyAt(index: number, counts: { caches: number; writable: number }): string {
  if (!Number.isSafeInteger(index) || index < 0 || index >= counts.caches + counts.writable) throw new RangeError('invalid index');
  return index < counts.caches ? `build.caches[${index}]` : `build.writable[${index - counts.caches}]`;
}

export type ProbeStop =
  | { id: 'devTargetUnsupported'; codes: ProbeCode[] }
  | { id: 'devTargetMountClash' | 'devTargetHiddenContent'; at: string };

/**
 * The notice of a stopping probe: an image the editor cannot run in first (fixing a path does not help), then a path
 * through a link, then content a tmpfs would hide, each by its first path.
 */
export function probeStop(codes: readonly ProbeCode[], counts: { caches: number; writable: number }): ProbeStop {
  const unsupported = codes.filter((c) => !c.startsWith('hidden:') && !c.startsWith('link:'));
  if (unsupported.length > 0 || codes.length === 0) return { id: 'devTargetUnsupported', codes: unsupported };
  const link = codes.find((c) => c.startsWith('link:'));
  if (link !== undefined) return { id: 'devTargetMountClash', at: probeKeyAt(Number(link.slice(5)), counts) };
  return { id: 'devTargetHiddenContent', at: probeKeyAt(Number(codes[0]!.slice(7)), counts) };
}
