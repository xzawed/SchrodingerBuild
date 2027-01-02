import { realpath, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join, posix, win32 } from 'node:path';
import {
  ALIVE_FILE,
  DEFAULT_IGNORED_MAX_BYTES,
  DRAFTS_ROOT,
  IGNORED_ROOT,
  IMPORT_ROOT,
  MAX_IGNORED_MAX_BYTES,
  OUTBOX_ROOT,
  PING_DEADLINE_MS,
  REPO_ROOT,
  WORKSPACE_ROOT,
  BUILTIN_DEV_IMAGES,
  isBuiltinDevImage,
  isImageRef,
  type BuiltinDevImage,
  type DevCacheName,
  type DevImageSpec,
} from '@sbuild/ext-protocol';
import { isMountPath } from '@sbuild/targets/rules';
import { COMMON_MACHINE_SETTINGS, LANGUAGES } from './languages.js';
import { isCloneId, isProjectId } from './repo.js';
import runFlags from './run-flags.json';

export type EditorKind = 'cursor' | 'code';
export type DevImage = BuiltinDevImage;

export const ATTACHED_CONTAINER = 'attached-container';
export const DEV_IMAGE_LABEL = 'io.sbuild.dev-image';
export const LANG_LABEL = 'io.sbuild.lang';

export function editorKind(uriScheme: string): EditorKind {
  return uriScheme === 'cursor' ? 'cursor' : 'code';
}

/** The editor's extension that resolves `attached-container` windows. Neither editor ships it built in. */
export function containersExtensionId(k: EditorKind): string {
  return k === 'cursor' ? 'anysphere.remote-containers' : 'ms-vscode-remote.remote-containers';
}

/**
 * Whether the reload command's rejection is the reload itself: as the window reloads, the editor rejects the pending
 * command with a cancellation error named `Canceled` while this extension host can still run for a moment (Cursor
 * 3.31.15, follow-up e2e 2026-12-06). The next window checks everything again. Any other rejection is a failed reload.
 */
export function reloadCanceled(err: unknown): boolean {
  // The error crosses from the workbench into the extension host, so only its name is checked, not its class.
  return typeof err === 'object' && err !== null && (err as { name?: unknown }).name === 'Canceled';
}

/** What one periodic container check means: only a definite "not running" ends the session. */
export function containerCheckVerdict(running: boolean | undefined): 'alive' | 'gone' | 'unknown' {
  if (running === undefined) return 'unknown';
  return running ? 'alive' : 'gone';
}

export function serverDir(k: EditorKind): string {
  return k === 'cursor' ? '/root/.cursor-server' : '/root/.vscode-server';
}

const OBSOLETE_SEPARATOR = '--sbuild-obsolete--';

/** Fixed script: the folders of the server's extensions folder, then its `.obsolete` JSON (uninstalled, not yet removed). */
export function listExtensionsScript(k: EditorKind): string {
  const dir = `${serverDir(k)}/extensions`;
  return `ls ${dir}; echo ${OBSOLETE_SEPARATOR}; cat ${dir}/.obsolete 2>/dev/null; true`;
}

/** Output of `listExtensionsScript`: an installed extension is a `<publisher.name>-<version>` folder not marked obsolete. */
export function extensionInListing(output: string, id: string): boolean {
  const [listing = '', obsoleteText = ''] = output.split(OBSOLETE_SEPARATOR);
  let obsolete: Record<string, unknown> = {};
  try {
    const parsed: unknown = JSON.parse(obsoleteText.trim() || '{}');
    if (parsed !== null && typeof parsed === 'object') obsolete = parsed as Record<string, unknown>;
  } catch {
    // A broken file marks nothing.
  }
  const gone = new Set(Object.keys(obsolete).map((k) => k.toLowerCase()));
  const prefix = `${id.toLowerCase()}-`;
  return listing.split('\n').some((line) => {
    const entry = line.trim().toLowerCase();
    return entry.startsWith(prefix) && /^\d/.test(entry.slice(prefix.length)) && !gone.has(entry);
  });
}

export function containerName(cloneId: string): string {
  return `sbuild-${cloneId.replace(/-/g, '').toLowerCase().slice(0, 12)}`;
}

export function attachedContainerUri(name: string): string {
  const hex = Buffer.from(JSON.stringify({ containerName: `/${name}` }), 'utf8').toString('hex');
  return `vscode-remote://${ATTACHED_CONTAINER}+${hex}${WORKSPACE_ROOT}`;
}

export function containerNameFromAuthority(authority: string): string | undefined {
  const prefix = `${ATTACHED_CONTAINER}+`;
  if (!authority.startsWith(prefix)) return undefined;
  const hex = authority.slice(prefix.length);
  if (hex.length === 0 || hex.length % 2 !== 0 || !/^[0-9a-f]+$/i.test(hex)) return undefined;
  try {
    const parsed: unknown = JSON.parse(Buffer.from(hex, 'hex').toString('utf8'));
    const name = (parsed as { containerName?: unknown } | null)?.containerName;
    if (typeof name !== 'string' || !name.startsWith('/') || name.length < 2) return undefined;
    return name.slice(1);
  } catch {
    return undefined;
  }
}

export function imageTag(lang: DevImage, extVersion: string): string {
  return `sbuild-dev-${lang}:${extVersion}`;
}

export class UnsupportedRepoPathError extends Error {
  constructor() {
    super('repository path must not contain a comma, a double quote or a control character');
    this.name = 'UnsupportedRepoPathError';
  }
}

export class UnsupportedDataPathError extends Error {
  constructor() {
    super('data folder path must not contain a comma, a double quote or a control character');
    this.name = 'UnsupportedDataPathError';
  }
}

// ',' separates --mount fields, '"' starts a CSV-quoted field and a line break ends the record.
const UNSAFE_MOUNT_SOURCE = /[,"\x00-\x1f]/;

/** Called before login, and again by `runArgs`. */
export function checkMountPaths(p: { repoPath: string; draftsPath: string; ignoredPath: string; outboxPath: string }): void {
  if (UNSAFE_MOUNT_SOURCE.test(p.repoPath)) throw new UnsupportedRepoPathError();
  if ([p.draftsPath, p.ignoredPath, p.outboxPath].some((dir) => UNSAFE_MOUNT_SOURCE.test(dir))) throw new UnsupportedDataPathError();
}

/**
 * A data folder (drafts, ignored, outbox) is the clone, inside it or around it. The container writes those folders,
 * so it would write into the clone past the host's checks (M7 design 5.1).
 */
export class DataDirOverlapError extends Error {
  constructor() {
    super('a data folder overlaps the clone');
    this.name = 'DataDirOverlapError';
  }
}

/** The message names only the code: the source is a plaintext path. */
export class ImportPathError extends Error {
  constructor(readonly code: 'unsafe' | 'relative' | 'unsupported' | 'overlap' | 'missing') {
    super(`import source rejected: ${code}`);
    this.name = 'ImportPathError';
  }
}

export type PathStyle = 'win32' | 'posix';

const hostPathStyle = (): PathStyle => (process.platform === 'win32' ? 'win32' : 'posix');

// `\\?\` and `\\.\` device paths skip Windows' own normalization.
const WIN_DEVICE_PATH = /^[\\/]{2}[?.][\\/]/;
const WIN_DRIVE_PATH = /^[A-Za-z]:[\\/]/;
const WIN_UNC_PATH = /^[\\/]{2}[^\\/]+[\\/][^\\/]+/;
// Windows drops a trailing dot or space from a name, so `repo.` opens `repo`.
const WIN_TRIMMED_NAME = /[. ]$/;

/**
 * Absolute (on Windows a drive or UNC path), the mount character rule, and after resolving `.`/`..`
 * neither the clone nor inside or around it (case ignored). Returns the resolved source, the form to mount.
 */
export function checkImportSource(p: { source: string; repoPath: string; pathStyle?: PathStyle }): string {
  const style = p.pathStyle ?? hostPathStyle();
  if (UNSAFE_MOUNT_SOURCE.test(p.source)) throw new ImportPathError('unsafe');
  let source: string;
  let repo: string;
  if (style === 'win32') {
    if (WIN_DEVICE_PATH.test(p.source)) throw new ImportPathError('unsupported');
    if (!WIN_DRIVE_PATH.test(p.source) && !WIN_UNC_PATH.test(p.source)) throw new ImportPathError('relative');
    const trimmed = p.source.split(/[\\/]/).some((seg) => seg !== '.' && seg !== '..' && WIN_TRIMMED_NAME.test(seg));
    if (trimmed) throw new ImportPathError('unsupported');
    source = win32.resolve(p.source);
    repo = win32.resolve(p.repoPath);
  } else {
    if (!p.source.startsWith('/')) throw new ImportPathError('relative');
    source = posix.resolve(p.source);
    repo = posix.resolve(p.repoPath);
  }
  if (pathsOverlap(source, repo, style)) throw new ImportPathError('overlap');
  return source;
}

/** One is the other, inside it or around it, case ignored; both already resolved in `style`. */
function pathsOverlap(a: string, b: string, style: PathStyle): boolean {
  const sep = style === 'win32' ? '\\' : '/';
  const dir = (x: string) => (x.endsWith(sep) ? x : x + sep).toLowerCase();
  return dir(a).startsWith(dir(b)) || dir(b).startsWith(dir(a));
}

/** Before login: the data folders as written, with `.`/`..` resolved, against the clone (`pathsOverlap`). */
export function checkDataDirsApart(p: { repoPath: string; dataDirs: readonly string[]; pathStyle?: PathStyle }): void {
  const style = p.pathStyle ?? hostPathStyle();
  const resolve = style === 'win32' ? win32.resolve : posix.resolve;
  const repo = resolve(p.repoPath);
  if (p.dataDirs.some((dir) => pathsOverlap(resolve(dir), repo, style))) throw new DataDirOverlapError();
}

/**
 * Once the data folders exist: `checkDataDirsApart` as written, then again with links (symlinks, junctions) resolved
 * on both sides, like `resolveImportSource`. A path that does not resolve throws its own error.
 */
export async function resolveDataDirsApart(p: { repoPath: string; dataDirs: readonly string[]; pathStyle?: PathStyle }): Promise<void> {
  checkDataDirsApart(p);
  const [repo, ...dataDirs] = await Promise.all([realpath(p.repoPath), ...p.dataDirs.map((dir) => realpath(dir))]);
  checkDataDirsApart({ repoPath: repo, dataDirs, pathStyle: p.pathStyle });
  // `realpath` keeps `\\localhost\c$\…` and `\\?\C:\…` apart from `C:\…`: the folders' own IDs decide.
  if (await dataDirsOverlapById({ repoPath: repo, dataDirs, pathStyle: p.pathStyle })) throw new DataDirOverlapError();
}

type StatOf = (path: string) => Promise<{ dev: bigint; ino: bigint }>;

/**
 * Whether a data folder is the clone, holds it or sits in it, judged by device and file ID (as `dotGitAliases`) along
 * each one's path up to its root: catches two spellings of one folder that no string comparison sees. A folder that
 * cannot be read, or a file ID of 0 (a file system without one), is skipped.
 */
export async function dataDirsOverlapById(p: {
  repoPath: string;
  dataDirs: readonly string[];
  pathStyle?: PathStyle;
  statOf?: StatOf;
}): Promise<boolean> {
  const statOf: StatOf = p.statOf ?? ((path) => stat(path, { bigint: true }));
  const { dirname } = (p.pathStyle ?? hostPathStyle()) === 'win32' ? win32 : posix;
  const idOf = async (path: string) => {
    const st = await statOf(path).catch(() => undefined);
    return st === undefined || st.ino === 0n ? undefined : `${st.dev}:${st.ino}`;
  };
  const upward = async (path: string) => {
    const ids = new Set<string>();
    for (let dir = path; ; dir = dirname(dir)) {
      const id = await idOf(dir);
      if (id !== undefined) ids.add(id);
      if (dirname(dir) === dir) return ids;
    }
  };
  const repoId = await idOf(p.repoPath);
  const aboveRepo = await upward(p.repoPath);
  for (const dir of p.dataDirs) {
    const dirId = await idOf(dir);
    if (dirId !== undefined && aboveRepo.has(dirId)) return true;
    if (repoId !== undefined && (await upward(dir)).has(repoId)) return true;
  }
  return false;
}

/**
 * `checkImportSource` as written, then again with links (symlinks, junctions) resolved on both sides.
 * Returns the folder to mount; `missing` when either path does not resolve or the source is not a folder.
 */
export async function resolveImportSource(p: { source: string; repoPath: string; pathStyle?: PathStyle }): Promise<string> {
  checkImportSource(p);
  const resolved = await Promise.all([realpath(p.source), realpath(p.repoPath)]).catch(() => undefined);
  if (resolved === undefined) throw new ImportPathError('missing');
  const real = checkImportSource({ source: resolved[0], repoPath: resolved[1], pathStyle: p.pathStyle });
  if (!(await stat(real).then((s) => s.isDirectory(), () => false))) throw new ImportPathError('missing');
  return real;
}

export type MountVerdict = 'ok' | 'repo-writable' | 'no-outbox' | 'unreadable';

/**
 * Checks the started container's mounts (`docker container inspect --format '{{json .Mounts}}'`), M7 Task 9: `ok` only
 * when exactly one mount is at `/repo`, every mount at or under it (`.git` and its other names) has `RW` exactly false,
 * no other mount that is not read-only has a source that is the clone's, inside it or holds it (case ignored: the
 * clone's host does not tell case apart), and exactly one is at `/outbox`. Docker stores a cleaned target; one it did
 * not clean is read the way the kernel resolves it. No `/repo`, two of them, a second `/outbox`, a target that is not
 * absolute or is the root, or output that is not that shape is `unreadable`. Only the verdict is logged.
 */
export function mountVerdict(json: string): MountVerdict {
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    return 'unreadable';
  }
  if (!Array.isArray(parsed)) return 'unreadable';
  const mounts: Array<{ dest: string; mount: Record<string, unknown> }> = [];
  for (const m of parsed as unknown[]) {
    if (m === null || typeof m !== 'object' || Array.isArray(m)) return 'unreadable';
    const d = Object.hasOwn(m, 'Destination') ? (m as Record<string, unknown>).Destination : undefined;
    if (typeof d !== 'string' || !d.startsWith('/')) return 'unreadable';
    const clean = posix.normalize(d);
    mounts.push({ dest: clean.length > 1 && clean.endsWith('/') ? clean.slice(0, -1) : clean, mount: m as Record<string, unknown> });
  }
  const repo = mounts.filter((m) => m.dest === REPO_ROOT);
  const outbox = mounts.filter((m) => m.dest === OUTBOX_ROOT);
  if (repo.length !== 1 || outbox.length > 1 || mounts.some((m) => m.dest === '/')) return 'unreadable';
  const readOnly = (mount: Record<string, unknown>) => Object.hasOwn(mount, 'RW') && mount.RW === false;
  const clone = mounts.filter((m) => m.dest === REPO_ROOT || m.dest.startsWith(`${REPO_ROOT}/`));
  if (clone.some(({ mount }) => !readOnly(mount))) return 'repo-writable';
  const repoSource = mountSource(repo[0].mount);
  if (repoSource !== undefined) {
    const within = (a: string, b: string) => a === b || a.startsWith(`${b}/`);
    for (const { mount } of mounts) {
      const source = mountSource(mount);
      if (readOnly(mount) || source === undefined) continue;
      if (within(source, repoSource) || within(repoSource, source)) return 'repo-writable';
    }
  }
  return outbox.length === 0 ? 'no-outbox' : 'ok';
}

/**
 * A mount's `Source` for comparing places on the host: `/` separators, lower case, no trailing slash, so the root is
 * `''` and holds every absolute path. None (tmpfs) is undefined.
 */
function mountSource(mount: Record<string, unknown>): string | undefined {
  const source = Object.hasOwn(mount, 'Source') ? mount.Source : undefined;
  if (typeof source !== 'string' || source === '') return undefined;
  return source.replaceAll('\\', '/').toLowerCase().replace(/\/+$/, '');
}

/**
 * What Docker says when it fails, and the fixed words the log gets for it: the failures a user can act on
 * (docs/extension.md lists them). Docker's own text never goes to the log: it names folders of this host, also in forms
 * of its own (`/run/desktop/mnt/host/c/...`). The first match counts, so a full disk comes before a mount: Docker
 * Desktop tries to make a missing Windows mount source, and that `mkdir` can fail for either.
 */
const DOCKER_FAILURES: ReadonlyArray<readonly [said: RegExp, reason: string]> = [
  [/error during connect|failed to connect to the docker API|cannot connect to the docker daemon|for API route and version/i, 'Docker is not reachable'],
  [/no space left on device|not enough space on the disk|not enough free space/i, 'no space left for Docker'],
  [/container name .+ is already in use/i, 'the container name is in use'],
  [/ports are not available|port is already allocated|address already in use/i, 'a port is in use or not allowed'],
  [/minimum memory limit|cannot allocate memory/i, 'not enough memory'],
  [/opening seccomp profile/i, 'the seccomp profile could not be read'],
  [
    /bind source path does not exist|is not shared from the host|error while creating mount source path|daemon: mkdir (?:[a-z]:|\\\\)|error mounting "\/|is not a valid Windows path|accessing specified distro mount service/i,
    'a folder to mount is missing or not shared with Docker',
  ],
  [
    /failed to resolve source metadata|failed to do request|failed to fetch|temporary failure|no such host|could not (?:resolve host|download)|handshake timeout|i\/o timeout|connection timed out|proxyconnect|x509:|toomanyrequests/i,
    'a download failed (network or proxy)',
  ],
];

const dockerFailureReason = (output: string): string => {
  const reason = DOCKER_FAILURES.find(([said]) => said.test(output))?.[1];
  return reason === undefined ? '' : `: ${reason}`;
};

/** A custom image or an import source gets the exit code only. */
export function dockerRunFailureLog(p: { code: number; stderr: string; custom: boolean; importing: boolean }): string {
  return `docker run exited ${p.code}${p.custom || p.importing ? '' : dockerFailureReason(p.stderr)}`;
}

/** `docker build` of a built-in image: the exit code, the step that failed, a fixed reason and where its output is. */
export function imageBuildFailureLog(p: { code: number; stderr: string }): string {
  // The summary of the failed step: an earlier step may have said the same words and gone on. Docker puts a time or a
  // step number before every line a step prints, so no such line starts like this.
  const summary = p.stderr.slice(Math.max(0, p.stderr.search(/^------\r?\n > \[/m)));
  const step = /^ > \[(?:[^\]]* )?(\d+\/\d+)\]/m.exec(summary)?.[1];
  // Docker has no record of a build that did not start.
  const recorded = /^#\d+ /m.test(p.stderr);
  return [
    `docker build exited ${p.code}`,
    step === undefined ? '' : ` at step ${step}`,
    dockerFailureReason(summary),
    recorded ? '. Docker keeps the output of its last builds: docker buildx history logs' : '',
  ].join('');
}

/**
 * Reads the plain progress output of `docker build` in chunks and passes on the number of each step (`2/9`) the first
 * time its header shows. Nothing else of the output is passed on.
 */
export function imageBuildSteps(onStep: (step: string) => void): (text: string) => void {
  const seen = new Set<string>();
  let rest = '';
  return (text) => {
    const lines = (rest + text).split('\n');
    rest = lines.pop()!;
    for (const line of lines) {
      const step = /^#\d+ \[(?:[^\]]* )?(\d+\/\d+)\]/.exec(line)?.[1];
      if (step === undefined || seen.has(step)) continue;
      seen.add(step);
      onStep(step);
    }
  };
}

/**
 * The seccomp profile in the extension's resources (copy-resources.mjs writes it from scripts/lib/seccomp.mjs): Docker's
 * default profile, except that no process may change RLIMIT_CORE. Without it a process could lower its core limit from
 * 1 to 0 and its crash dump would reach the host through WSL (docs/operations/plaintext-locations.md).
 */
export const SECCOMP_RESOURCE = 'seccomp.json';

/**
 * `<base>/SchrodingerBuild/{drafts,ignored,outbox}/<projectId>/<cloneId>`; base is an absolute LOCALAPPDATA, else
 * `~/.local/share`. The outbox takes the engine's ciphertext before the host applies it to the clone (M7 design 5.1).
 */
export function hostDataDirs(p: { projectId: string; cloneId: string; localAppData?: string; home: string }): {
  drafts: string;
  ignored: string;
  outbox: string;
} {
  if (!isProjectId(p.projectId) || !isCloneId(p.cloneId)) throw new TypeError('invalid project or clone ID');
  const root = p.localAppData && isAbsolute(p.localAppData) ? p.localAppData : join(p.home, '.local', 'share');
  const base = join(root, 'SchrodingerBuild');
  return {
    drafts: join(base, 'drafts', p.projectId, p.cloneId),
    ignored: join(base, 'ignored', p.projectId, p.cloneId),
    outbox: join(base, 'outbox', p.projectId, p.cloneId),
  };
}

/** `hostDataDirs` of this host (LOCALAPPDATA, home folder) for a session's IDs. */
export function sessionDataDirs(ids: { projectId: string; cloneId: string }): { drafts: string; ignored: string; outbox: string } {
  return hostDataDirs({ projectId: ids.projectId, cloneId: ids.cloneId, localAppData: process.env.LOCALAPPDATA, home: homedir() });
}

/**
 * Pinned for every image, so a custom image's ENTRYPOINT, CMD or USER cannot turn the watchdog off.
 * Both files must exist in the image; without them `docker run` fails.
 */
export const WATCH_ENTRYPOINT = '/usr/bin/tini';
export const WATCH_COMMAND = ['--', '/usr/local/bin/sbuild-watch'] as const;
/**
 * sbuild-watch stops the container once the alive file is this old (or, without one, the container). The workspace
 * extension locks itself after the same silence.
 */
export const ALIVE_TIMEOUT_SEC = PING_DEADLINE_MS / 1000;

/**
 * Fixed `sh -c` script: refreshes the watch's alive file while the workspace extension is installed, which in Cursor
 * waits on the editor's publisher-trust dialog. Pings need that extension, and the watch counts from container start
 * (M3-B design 5.5). Runs only during that install, so it stops when the editor dies.
 */
export const SETUP_ALIVE_SCRIPT = `touch ${ALIVE_FILE}`;

/**
 * The PATH sbuild's own commands in a container run with (M13 design 5.6, G2): what they run (rm, grep, stat, tr, the
 * shell's tools) must not come from an image's `ENV PATH` or a tool planted in a writable folder. Standard folders
 * only. `images/common/sbuild-watch` sets the same value (container.test.ts holds the two equal).
 */
export const FIXED_PATH = '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin';

/** Loader variables an image may set; emptied for sbuild's commands so no library is preloaded into them (A7). */
const CLEARED_LOADER_ENV = ['LD_PRELOAD', 'LD_LIBRARY_PATH', 'LD_AUDIT', 'GCONV_PATH'] as const;

/** `docker exec` options for every sbuild command in a container: the fixed PATH and empty loader variables. */
export const FIXED_EXEC_ENV: readonly string[] = [
  '-e',
  `PATH=${FIXED_PATH}`,
  ...CLEARED_LOADER_ENV.flatMap((name) => ['-e', `${name}=`]),
];

/**
 * Fixed `sh -c` script run after every attach (and again shortly after): removes what the container extension set
 * up from the host although the settings above say no. Measured in the M3-B final review: Cursor copied the git config
 * (with the e-mail address) and forwarded the host SSH agent on a profile's first session; VS Code forwarded the GPG
 * agent and left a git credential helper and its host channel (`REMOTE_CONTAINERS_IPC`). Unlinking a socket stops new
 * connections through it. The sockets the container's processes are told to use are found through their environment,
 * whatever their names; only those under /tmp, /root and /run are removed (never a workspace file). Prints how many
 * entries it removed and how many are still there afterwards: anything left (a socket it could not remove, one
 * outside those folders) ends the session (fail closed, security review). The third number is 1 when a credential folder
 * of VS Code's agent host was there, removed or not: a connection made before stays open (agent host block design 4).
 * It prints nothing when it could not look at every process: at the container's limit on tasks (`run-flags.json`) the
 * shell cannot start `tr` and `grep`, and an empty list is not a clean one. `end` closes a whole list; an entry's line
 * begins with its name, so no value can read as it.
 */
export const HOST_FORWARD_CLEANUP_SCRIPT = [
  'n=0',
  'left=0',
  'fwd=0',
  'lists=0',
  'files="/root/.gitconfig /root/.config/git/config /root/.ssh/known_hosts /root/.docker/config.json /root/.gnupg/S.gpg-agent /root/.gnupg/S.gpg-agent.* /tmp/cursor-remote-ssh-*.sock /tmp/vscode-ssh-auth-*.sock /tmp/vscode-remote-containers-*.js"',
  "socks() { for e in /proc/[0-9]*/environ; do tr '\\0' '\\n' < \"$e\" 2>/dev/null | grep -E '^(SSH_AUTH_SOCK|REMOTE_CONTAINERS_IPC)='; done; echo end; }",
  'for f in $files; do if [ -e "$f" ] || [ -L "$f" ]; then rm -f -- "$f" && n=$((n+1)); fi; done',
  // VS Code 1.149.0+'s agent host: git.sock and ssh-agent.sock in /tmp/vscode-ah-fwd-*, links to forwarded sockets in
  // other /tmp/vscode-ah-* folders, and the GPG agent in GnuPG's socket folder (agent host forwarding plan). The same
  // globs as images/common/sbuild-watch: GnuPG's sockets first and without -r (a folder in a linked /root/.gnupg's
  // target stays, and is counted below), then the credential folders, then the rest. rm's errors would name the path.
  'for p in /root/.gnupg/S.*; do if [ -e "$p" ] || [ -L "$p" ]; then rm -f -- "$p" 2>/dev/null && n=$((n+1)); fi; done',
  'for p in /tmp/vscode-ah-fwd-*; do if [ -e "$p" ] || [ -L "$p" ]; then fwd=1; rm -rf -- "$p" 2>/dev/null && n=$((n+1)); fi; done',
  'for p in /tmp/vscode-ah-*; do if [ -e "$p" ] || [ -L "$p" ]; then rm -rf -- "$p" 2>/dev/null && n=$((n+1)); fi; done',
  // One path per line, read as one word (a path may hold a space; Grok review). A here-document keeps the loop in
  // this shell (so the counts survive) without a temp file in /tmp that container code could replace.
  'while IFS= read -r v; do if [ "$v" = end ]; then lists=$((lists+1)); continue; fi; v=${v#*=}; case "$v" in /tmp/*|/root/*|/run/*) if [ -S "$v" ] || [ -L "$v" ]; then rm -f -- "$v" && n=$((n+1)); fi;; esac; done <<SBUILD_SOCKS',
  '$(socks)',
  'SBUILD_SOCKS',
  'for f in $files; do if [ -e "$f" ] || [ -L "$f" ]; then left=$((left+1)); fi; done',
  'for p in /tmp/vscode-ah-* /root/.gnupg/S.*; do if [ -e "$p" ] || [ -L "$p" ]; then left=$((left+1)); fi; done',
  'while IFS= read -r v; do if [ "$v" = end ]; then lists=$((lists+1)); continue; fi; v=${v#*=}; if [ -n "$v" ] && { [ -S "$v" ] || [ -L "$v" ]; }; then left=$((left+1)); fi; done <<SBUILD_SOCKS',
  '$(socks)',
  'SBUILD_SOCKS',
  '[ "$lists" = 2 ] || exit 1',
  'echo "$n $left $fwd"',
].join('\n');

/**
 * Periodic cleanups in a row that could not run before the session ends (10 s apart: 30 s). One that does not answer
 * fails at `execScript`'s 60 s, so container code slowing the cleanup (a large folder to remove) ends it in about 3 min.
 */
export const HOST_FORWARD_MAX_FAILURES = 3;

/**
 * One periodic cleanup's verdict for the session. Anything left ends it; so do repeated failures, since container
 * code could keep the cleanup failing while a late forwarding stays usable (Cursor Security Agent on PR #109).
 * A single failure is retried on the next check.
 */
export function hostForwardCheck(failures: number, result: 'clean' | 'left' | 'failed'): { failures: number; end: boolean } {
  if (result === 'left') return { failures: 0, end: true };
  if (result === 'clean') return { failures: 0, end: false };
  const next = failures + 1;
  return { failures: next, end: next >= HOST_FORWARD_MAX_FAILURES };
}

/** What `HOST_FORWARD_CLEANUP_SCRIPT` prints; undefined for anything else. */
export function hostForwardCleanupCount(stdout: string): HostForwardCounts | undefined {
  const m = /^(\d{1,6}) (\d{1,6}) ([01])\n?$/.exec(stdout);
  return m === null ? undefined : { removed: Number(m[1]), left: Number(m[2]), channel: m[3] === '1' };
}

export interface HostForwardCounts {
  removed: number;
  left: number;
  /** A credential folder of VS Code's agent host was there when the cleanup started. */
  channel: boolean;
}

/** The two status lines of `images/common/sbuild-watch`: at its start and every 5 s, on stderr. */
export const WATCH_NOT_SEEN_LINE = 'sbuild-watch: agent host channel not seen';
export const WATCH_SEEN_LINE = 'sbuild-watch: agent host channel seen';
const WATCH_LINE = new RegExp(`^(\\d{4}-\\d\\d-\\d\\dT\\d\\d:\\d\\d:\\d\\d\\.\\d{9}Z) (${WATCH_NOT_SEEN_LINE}|${WATCH_SEEN_LINE})$`, 'gm');

/**
 * `none`: no status line (an old watch, or a stopped one). `failed`: the log could not be read, or not all of it, and
 * what was read holds no `seen`.
 */
export type WatchState = 'seen' | 'notSeen' | 'none' | 'failed';

/**
 * What the watch said in one `docker logs -t` answer (agent host block design 4). `last` is the time of its last line,
 * for the next read: `--since` gives the line of that very time again, so lines up to `after` do not count. Docker
 * writes every time in UTC with nine digits, so times compare as text.
 */
export function watchStatus(read: { code: number; stdout: string; stderr: string }, after?: string): { state: WatchState; last?: string } {
  let last: string | undefined;
  let seen = false;
  for (const [, time, line] of read.stderr.matchAll(WATCH_LINE)) {
    if (after !== undefined && time! <= after) continue;
    last = time;
    if (line === WATCH_SEEN_LINE) seen = true;
  }
  if (seen) return { state: 'seen', last };
  if (read.code !== 0) return { state: 'failed' };
  return last === undefined ? { state: 'none' } : { state: 'notSeen', last };
}

/**
 * One cleanup and what the watch said, as one result. A channel that was there is 'left' although it was removed: a
 * connection made before stays open. `watch` is undefined in Cursor, which has no agent host.
 */
export function hostForwardResult(counts: HostForwardCounts | undefined, watch: WatchState | undefined): 'clean' | 'left' | 'failed' {
  if (watch === 'seen' || (counts !== undefined && (counts.channel || counts.left > 0))) return 'left';
  return counts === undefined || watch === 'none' || watch === 'failed' ? 'failed' : 'clean';
}

// M3-B design 5.8: a proxy for dev image builds and the dev container, where container DNS cannot resolve
// registries. The value is never a secret: user info, a path, a query and a fragment are all refused.
const PROXY_NAMES = ['HTTP_PROXY', 'HTTPS_PROXY', 'http_proxy', 'https_proxy'] as const;
const NO_PROXY = 'localhost,127.0.0.1';

export type ContainerProxy = { kind: 'none' } | { kind: 'ok'; url: string } | { kind: 'invalid' };

/** The `sbuild.containerProxy` setting: `http(s)://host[:port]` with at most a trailing `/`; `url` is the origin. */
export function containerProxySetting(value: unknown): ContainerProxy {
  if (value === undefined || value === null) return { kind: 'none' };
  if (typeof value !== 'string') return { kind: 'invalid' };
  if (value.trim() === '') return { kind: 'none' };
  // URL drops an empty query or fragment, so the raw text is checked as well.
  if (/[\s?#]/.test(value)) return { kind: 'invalid' };
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return { kind: 'invalid' };
  }
  const plain =
    (url.protocol === 'http:' || url.protocol === 'https:') &&
    url.username === '' &&
    url.password === '' &&
    url.hostname !== '' &&
    url.pathname === '/' &&
    url.search === '' &&
    url.hash === '';
  return plain ? { kind: 'ok', url: url.origin } : { kind: 'invalid' };
}

function checkedProxy(proxy: string): string {
  const v = containerProxySetting(proxy);
  if (v.kind !== 'ok' || v.url !== proxy) throw new TypeError('invalid proxy');
  return proxy;
}

/** Six `-e` pairs: the four proxy names, then NO_PROXY in both cases. */
export function proxyEnvArgs(url: string): string[] {
  const proxy = checkedProxy(url);
  return [...PROXY_NAMES.flatMap((n) => ['-e', `${n}=${proxy}`]), '-e', `NO_PROXY=${NO_PROXY}`, '-e', `no_proxy=${NO_PROXY}`];
}

/**
 * Four `--build-arg`s, one per proxy name; none without a proxy. Docker keeps these predefined args out of the image
 * unless its Dockerfile declares an `ARG` of the same name (M13 design 5.4, L16).
 */
export function proxyBuildArgs(proxy?: string): string[] {
  return proxy === undefined ? [] : PROXY_NAMES.flatMap((n) => ['--build-arg', `${n}=${checkedProxy(proxy)}`]);
}

/** `docker build` for a built-in image. */
export function devImageBuildArgs(tag: string, imagesDir: string, lang: DevImage, proxy?: string): string[] {
  return ['build', ...proxyBuildArgs(proxy), '-t', tag, '-f', join(imagesDir, `dev-${lang}`, 'Dockerfile'), imagesDir];
}

/**
 * M3-B design 5.10: the editor forwards container ports to the host. With `remote.localPortHost` other than the
 * default `localhost`, they open on every interface (the LAN), so editing does not start or the session ends.
 */
export function localPortHostVerdict(value: unknown): 'ok' | 'exposed' {
  return value === undefined || value === 'localhost' ? 'ok' : 'exposed';
}

// Dependency caches (M3-B design 5.6, D7): fixed names on fixed paths, so a compile cache or a language-server
// index can never be put on a disk volume. Each language entry in languages.ts holds the paths of its caches;
// test/languages.test.ts pins every name to its path.
const DEV_CACHE_TARGETS = Object.assign({}, ...BUILTIN_DEV_IMAGES.map((id) => LANGUAGES[id].caches)) as Record<DevCacheName, string>;

export function devCacheTarget(name: DevCacheName): string {
  return DEV_CACHE_TARGETS[name];
}

/** Shared by the clones of a project and never removed automatically. Holds no plaintext name. */
export function devCacheVolume(projectId: string, name: DevCacheName): string {
  return `sbuild-devcache-${projectId.slice(0, 8)}-${name}`;
}

/** `docker volume inspect` labels: absent volume → create; ours → ok; anything else → foreign (never mounted). */
export function devCacheVolumeVerdict(labels: Record<string, string> | undefined, projectId: string): 'create' | 'ok' | 'foreign' {
  if (labels === undefined) return 'create';
  return labels['io.sbuild'] === '1' && labels['io.sbuild.project'] === projectId && labels['io.sbuild.kind'] === 'devcache'
    ? 'ok'
    : 'foreign';
}

/**
 * After `docker volume create`: it also returns 0 when a volume of that name already exists (created by someone
 * else after our inspect), and then keeps that volume's labels. Only labels read back afterwards count.
 */
export function devCacheVolumeAfterCreate(labels: Record<string, string> | undefined, projectId: string): 'ok' | 'foreign' | 'failed' {
  const verdict = devCacheVolumeVerdict(labels, projectId);
  return verdict === 'create' ? 'failed' : verdict;
}

export type DotGitKind = 'dir' | 'file';

/** The message names only the code: the clone path is not logged. */
export class UnsupportedDotGitError extends Error {
  constructor(readonly code: 'missing' | 'other') {
    super(`.git is ${code === 'missing' ? 'missing' : 'not a folder or a regular file'}`);
    this.name = 'UnsupportedDotGitError';
  }
}

/**
 * D6: the container mounts the clone's .git read-only. A clone has a .git folder, a git worktree a .git file;
 * anything else (a symlink, which `lstat` reports as neither) cannot be mounted safely.
 */
export function dotGitKind(st: { isDirectory(): boolean; isFile(): boolean } | undefined): DotGitKind {
  if (st === undefined) throw new UnsupportedDotGitError('missing');
  if (st.isDirectory()) return 'dir';
  if (st.isFile()) return 'file';
  throw new UnsupportedDotGitError('other');
}
const ALIVE_TIMEOUT_ENV = `SBUILD_ALIVE_TIMEOUT_SEC=${ALIVE_TIMEOUT_SEC}`;

/** Every upper/lower-case spelling of a name (its letters only). */
function caseVariants(name: string): string[] {
  let out = [''];
  for (const ch of name) {
    const forms = ch.toLowerCase() === ch.toUpperCase() ? [ch] : [ch.toLowerCase(), ch.toUpperCase()];
    out = out.flatMap((prefix) => forms.map((f) => prefix + f));
  }
  return out;
}

/**
 * Other names of the clone's `.git` on a case-insensitive host (Windows NTFS, macOS APFS): its case variants, and
 * the Windows 8.3 short names `GIT~1`–`GIT~9` in every case (the host folds `git~1` onto `GIT~1`). In the container
 * they reach the host `.git` through the `/repo` mount, so each one the host resolves to `.git` gets the same
 * read-only mount (M3-B final review, measured while `/repo` was writable). Since M7 `/repo` is read-only itself; these
 * mounts are kept as a second layer (M7 design 5.9). A case-sensitive host resolves none of them.
 */
export const DOT_GIT_ALIAS_CANDIDATES: readonly string[] = [
  ...caseVariants('.git').filter((n) => n !== '.git'),
  ...[1, 2, 3, 4, 5, 6, 7, 8, 9].flatMap((n) => caseVariants(`git~${n}`)),
];

export function isDotGitAlias(name: string): boolean {
  return DOT_GIT_ALIAS_CANDIDATES.includes(name);
}

/**
 * The candidates the host resolves to the same entry as the clone's `.git` (same device and file ID). Where the file
 * system reports file ID 0, identity cannot be told, and every candidate that exists counts: a read-only mount over
 * some other entry is harmless, a missed alias is not.
 */
export async function dotGitAliases(
  repoPath: string,
  statOf: (path: string) => Promise<{ dev: bigint; ino: bigint }> = (path) => stat(path, { bigint: true }),
): Promise<string[]> {
  const real = await statOf(join(repoPath, '.git')).catch(() => undefined);
  if (real === undefined) return [];
  const aliases: string[] = [];
  for (const name of DOT_GIT_ALIAS_CANDIDATES) {
    const st = await statOf(join(repoPath, name)).catch(() => undefined);
    if (st !== undefined && st.dev === real.dev && st.ino === real.ino) aliases.push(name);
  }
  return aliases;
}

const IMAGE_ID = /^sha256:[0-9a-f]{64}$/;

/** An image ID as `docker image inspect` gives it: never read as a reference to pull. */
export function isImageId(value: unknown): value is string {
  return typeof value === 'string' && IMAGE_ID.test(value);
}

/** An architecture as docker names it (`amd64`, `arm64`): letters and digits only, so it can be part of a volume name. */
export function isArchitecture(value: unknown): value is string {
  return typeof value === 'string' && /^[a-z0-9]+$/.test(value);
}

/**
 * The volumes of the editor server and the extensions, shared by every clone. One pair per architecture (M15 design
 * 5.1): a container must not run another architecture's server, and the bundle looks only at extension IDs. amd64
 * keeps the names from before, or an update would download everything again.
 */
export function editorVolumes(kind: EditorKind, arch: string): { bin: string; ext: string } {
  if (!isArchitecture(arch)) throw new TypeError('invalid architecture');
  const suffix = arch === 'amd64' ? '' : `-${arch}`;
  return { bin: `sbuild-${kind}-bin${suffix}`, ext: `sbuild-${kind}-ext${suffix}` };
}

/**
 * Absolute only, so no value Docker reads as a keyword (`unconfined`) can get through. Docker opens the file itself
 * and refuses to start the container when it cannot, so a missing profile never means an unfiltered container.
 */
export function checkSeccompProfile(profile: string): string {
  if (typeof profile !== 'string' || profile.includes('\0') || !(win32.isAbsolute(profile) || posix.isAbsolute(profile))) {
    throw new TypeError('invalid seccomp profile');
  }
  return profile;
}

/**
 * The only place the dev container run arguments are defined. No slot can carry a secret.
 * `image` is the inspected ID (`sha256:…`) of the image and `arch` its architecture, both from one inspect
 * (`imagePlatform`): a tag could move in between, and another architecture's volumes would be mounted.
 */
export function runArgs(p: {
  name: string;
  image: string;
  /** The image's architecture: picks the editor volumes. */
  arch: string;
  projectId: string;
  cloneId: string;
  /** New for every start: names its container among all of the clone (`removeFailedStart`). */
  startId: string;
  repoPath: string;
  draftsPath: string;
  ignoredPath: string;
  /** Writable: the engine writes ciphertext there and asks the host to apply it (M7). */
  outboxPath: string;
  kind: EditorKind;
  /** Plaintext source of an import, mounted read-only at /import. */
  importPath?: string;
  /** `/workspace` tmpfs size from `dev.memory`; absent keeps `run-flags.json`. */
  workspaceBytes?: number;
  /** `dev.caches`: one disk volume per name, on its fixed path. */
  caches?: readonly DevCacheName[];
  /** `sbuild.containerProxy` origin (5.8); never a secret. */
  proxy?: string;
  /** Names the host resolves to the clone's `.git` (`dotGitAliases`); each is mounted read-only like `.git`. */
  dotGitAliases?: readonly string[];
  /** Absolute host path of the seccomp profile (`SECCOMP_RESOURCE` in the extension's resources). */
  seccompProfile: string;
  /** The chosen target's `build.caches` and `build.writable` tmpfs, exactly as `planTargetTmpfs` gave them (M13 5.7). */
  targetTmpfs?: readonly string[];
}): string[] {
  checkMountPaths(p);
  const profile = checkSeccompProfile(p.seccompProfile);
  for (const alias of p.dotGitAliases ?? []) if (!isDotGitAlias(alias)) throw new TypeError('invalid .git alias');
  // Only what the plan would mount: no clash, nothing under /root or /tmp, no repeat.
  const targetTmpfs = p.targetTmpfs ?? [];
  const planned = planTargetTmpfs({ caches: targetTmpfs, writable: [], devCaches: p.caches ?? [] });
  if (planned.kind !== 'ok' || planned.tmpfs.length !== targetTmpfs.length) throw new TypeError('invalid target tmpfs');
  // The mounted path must be exactly the checked one.
  if (p.importPath !== undefined && checkImportSource({ source: p.importPath, repoPath: p.repoPath }) !== p.importPath) {
    throw new ImportPathError('unsupported');
  }
  if (!isImageRef(p.image) && !IMAGE_ID.test(p.image)) throw new TypeError('invalid image');
  if (p.workspaceBytes !== undefined && !(Number.isSafeInteger(p.workspaceBytes) && p.workspaceBytes > 0)) {
    throw new TypeError('invalid workspace size');
  }
  const dir = serverDir(p.kind);
  const volumes = editorVolumes(p.kind, p.arch);
  const flags = (runFlags as string[]).map((flag) =>
    p.workspaceBytes !== undefined && flag.startsWith(`${WORKSPACE_ROOT}:`) ? `${WORKSPACE_ROOT}:exec,size=${p.workspaceBytes}` : flag,
  );
  return [
    'run',
    '-d',
    ...flags,
    ...targetTmpfs.flatMap((path) => ['--tmpfs', `${path}:${TARGET_TMPFS_FLAG}`]),
    '--security-opt',
    `seccomp=${profile}`,
    '--entrypoint',
    WATCH_ENTRYPOINT,
    '--user',
    '0:0',
    '-e',
    ALIVE_TIMEOUT_ENV,
    ...(p.proxy === undefined ? [] : proxyEnvArgs(p.proxy)),
    '--name',
    p.name,
    '--label',
    'io.sbuild=1',
    '--label',
    `io.sbuild.project=${p.projectId}`,
    '--label',
    `io.sbuild.clone=${p.cloneId}`,
    '--label',
    `io.sbuild.start=${p.startId}`,
    // M7: the container never writes the clone; the engine hands its writes to the host through /outbox.
    '--mount',
    `type=bind,source=${p.repoPath},target=${REPO_ROOT},readonly`,
    // D6: code in the container must not plant git hooks or config that the host's git would run.
    // Kept even with /repo read-only, so neither depends on the other.
    '--mount',
    `type=bind,source=${join(p.repoPath, '.git')},target=${REPO_ROOT}/.git,readonly`,
    ...(p.dotGitAliases ?? []).flatMap((alias) => ['--mount', `type=bind,source=${join(p.repoPath, '.git')},target=${REPO_ROOT}/${alias},readonly`]),
    '--mount',
    `type=bind,source=${p.draftsPath},target=${DRAFTS_ROOT}`,
    '--mount',
    `type=bind,source=${p.ignoredPath},target=${IGNORED_ROOT}`,
    '--mount',
    `type=bind,source=${p.outboxPath},target=${OUTBOX_ROOT}`,
    ...(p.importPath === undefined ? [] : ['--mount', `type=bind,source=${p.importPath},target=${IMPORT_ROOT},readonly`]),
    '--mount',
    `type=volume,source=${volumes.bin},target=${dir}/bin`,
    '--mount',
    `type=volume,source=${volumes.ext},target=${dir}/extensions`,
    ...(p.caches ?? []).flatMap((name) => ['--mount', `type=volume,source=${devCacheVolume(p.projectId, name)},target=${devCacheTarget(name)}`]),
    p.image,
    ...WATCH_COMMAND,
  ];
}

export type DevImageChoice =
  | { kind: 'builtin'; lang: DevImage; source: 'yml' | 'git' }
  | { kind: 'image'; ref: string }
  | { kind: 'ask' };

/** schrodinger.yml first, then git config, then ask. */
export function chooseDevImage(yml: DevImageSpec | undefined, git: DevImage | undefined): DevImageChoice {
  if (yml?.kind === 'builtin') return { kind: 'builtin', lang: yml.lang, source: 'yml' };
  if (yml?.kind === 'image') return { kind: 'image', ref: yml.ref };
  if (git !== undefined) return { kind: 'builtin', lang: git, source: 'git' };
  return { kind: 'ask' };
}

export interface ImageFacts {
  id: string;
  dev: boolean;
  lang: DevImage | undefined;
  volumes: number;
  /** `Config.Env` entries starting with `SBUILD_`. */
  sbuildEnv: number;
  /** `Config.OnBuild` triggers: a child build runs them (M13 design 5.5). */
  onBuild: number;
  /**
   * The loader variables of `Config.Env`, set only when present. Judged on the host by `loaderEnvVerdict`; never logged
   * (M13 design 5.6). A name given more than once (an image config can, a Dockerfile cannot) is combined so that every
   * entry is judged: glibc's loader takes the last `LD_PRELOAD` and `LD_LIBRARY_PATH`, loads every `LD_AUDIT`, and
   * `getenv` returns the first `GCONV_PATH` (Grok review).
   */
  loader: LoaderEnv;
}

export interface LoaderEnv {
  preload?: string;
  audit?: string;
  gconv?: string;
  libraryPath?: string;
}

const LOADER_ENV_NAMES: Record<string, keyof LoaderEnv> = {
  LD_PRELOAD: 'preload',
  LD_AUDIT: 'audit',
  GCONV_PATH: 'gconv',
  LD_LIBRARY_PATH: 'libraryPath',
};

/**
 * Loader variables of `Config.Env` entries, each read up to its first NUL as `execve` passes it (a JSON string may
 * hold U+0000; Cursor Security Agent). An entry without `=` is no variable the loader can read. Of repeated
 * entries, `LD_PRELOAD`, `LD_AUDIT` and `GCONV_PATH` keep the first non-empty value, and `LD_LIBRARY_PATH` joins its
 * non-empty values: the verdict then sees each.
 */
function loaderEnv(env: readonly unknown[]): LoaderEnv {
  const loader: LoaderEnv = {};
  for (const raw of env) {
    if (typeof raw !== 'string') continue;
    const nul = raw.indexOf('\0');
    const entry = nul < 0 ? raw : raw.slice(0, nul);
    const eq = entry.indexOf('=');
    if (eq < 0) continue;
    const name = entry.slice(0, eq);
    if (!Object.hasOwn(LOADER_ENV_NAMES, name)) continue;
    const field = LOADER_ENV_NAMES[name]!;
    const value = entry.slice(eq + 1);
    const before = loader[field];
    if (before === undefined || before === '') loader[field] = value;
    else if (field === 'libraryPath' && value !== '') loader[field] = `${before}:${value}`;
  }
  return loader;
}

/** A target tmpfs is a limit, not a reservation, like /root's (M13 design 5.7). */
export const TARGET_TMPFS_FLAG = 'exec,size=2g';

/** The editor container's own mounts (M13 design 5.7). `dev.caches` paths join them. */
const EDITOR_MOUNTS = ['/workspace', REPO_ROOT, DRAFTS_ROOT, IGNORED_ROOT, OUTBOX_ROOT, IMPORT_ROOT, '/run/sbuild', '/root/.cursor-server', '/root/.vscode-server'];

/**
 * The fixed PATH's folders and the overlay's files (`/usr/bin/tini`, the watch, `/etc/profile.d/sbuild-path.sh`) are
 * all under these, with the kernel file systems (M13 design 5.7, [설계자 판단]).
 */
const SYSTEM_FOLDERS = ['/bin', '/sbin', '/lib', '/lib32', '/lib64', '/libx32', '/usr', '/etc', '/proc', '/sys', '/dev', '/run', '/boot'];

/** The editor's tmpfs that a target path may be under: it shares their limit and gets no tmpfs of its own. */
const SHARED_TMPFS = ['/root', '/tmp'];

export type TargetTmpfsPlan = { kind: 'ok'; tmpfs: string[] } | { kind: 'clash'; at: string };

/**
 * The tmpfs a target's `build.caches` and `build.writable` paths get in the editor container (M13 design 5.7). Every
 * path is checked first: at, under or above an editor mount, a `dev.caches` path or a system folder, or at or above
 * `/root` or `/tmp`, is a clash, named by its key position only (`build.caches[N]`, never the path). Checked after
 * the skip, `/root/go/pkg/mod` would land on a `dev.caches` disk volume. Then paths under `/root` or `/tmp` are
 * left out and a repeated path is mounted once, in order. A path `isMountPath` refuses is a clash too.
 */
export function planTargetTmpfs(p: {
  caches: readonly string[];
  writable: readonly string[];
  devCaches: readonly DevCacheName[];
}): TargetTmpfsPlan {
  const around = [...EDITOR_MOUNTS, ...p.devCaches.map(devCacheTarget), ...SYSTEM_FOLDERS].map(foldedSegments);
  const shared = SHARED_TMPFS.map(foldedSegments);
  const entries = [
    ...p.caches.map((path, i) => ({ path, at: `build.caches[${i}]` })),
    ...p.writable.map((path, i) => ({ path, at: `build.writable[${i}]` })),
  ];
  for (const { path, at } of entries) {
    if (!isMountPath(path)) return { kind: 'clash', at };
    const folded = foldedSegments(path);
    const clash = around.some((m) => atOrUnder(folded, m) || atOrUnder(m, folded)) || shared.some((m) => atOrUnder(m, folded));
    if (clash) return { kind: 'clash', at };
  }
  const tmpfs: string[] = [];
  for (const { path } of entries) {
    const folded = foldedSegments(path);
    if (!shared.some((m) => atOrUnder(folded, m)) && !tmpfs.includes(path)) tmpfs.push(path);
  }
  return { kind: 'ok', tmpfs };
}

/**
 * Every place the editor container can write (M13 design 5.6): its tmpfs, its bind mounts, the dependency caches the
 * start mounts, and the chosen target's `build.caches` and `writable` tmpfs. `/repo` and its `.git` mounts are
 * read-only.
 */
export function editorWritablePaths(p: { devCaches: readonly DevCacheName[]; targetTmpfs: readonly string[] }): string[] {
  return [
    '/workspace',
    '/root',
    '/tmp',
    '/run/sbuild',
    '/drafts',
    '/ignored',
    '/outbox',
    '/import',
    ...p.devCaches.map(devCacheTarget),
    ...p.targetTmpfs,
  ];
}

/** Kernel file systems: their links (`/proc/self/root/workspace`, `/dev/fd`) are no image content (L5). */
const NOT_IMAGE_CONTENT = ['/proc', '/dev', '/sys'];

/** An absolute path's segments after folding `.` and `..` as text, as the kernel does when it opens the path. */
function foldedSegments(path: string): string[] {
  const out: string[] = [];
  for (const segment of path.split('/')) {
    if (segment === '' || segment === '.') continue;
    if (segment === '..') out.pop();
    else out.push(segment);
  }
  return out;
}

/** `path` is `base` or under it, segment by segment (`/root` is not above `/rootfs`). */
function atOrUnder(path: readonly string[], base: readonly string[]): boolean {
  return base.length <= path.length && base.every((segment, i) => path[i] === segment);
}

/**
 * The loader variables of an image whose `Config.Env` the watch's `/bin/sh` starts with, before it can clear them
 * (M13 design 5.6, Bugbot). `LD_PRELOAD`, `LD_AUDIT` and `GCONV_PATH` must be empty. Every `LD_LIBRARY_PATH` entry
 * (glibc splits on `:` and `;`) must be absolute, without the loader's `$` tokens (`$ORIGIN`, `$LIB`, `$PLATFORM`,
 * which a textual fold cannot see), and, folded, neither at or under a writable place nor in a kernel file system.
 * An empty entry is the working folder. An empty `LD_LIBRARY_PATH` is none.
 */
export function loaderEnvVerdict(loader: LoaderEnv, writable: readonly string[]): 'ok' | 'rejected' {
  if ((loader.preload ?? '') !== '' || (loader.audit ?? '') !== '' || (loader.gconv ?? '') !== '') return 'rejected';
  const libraryPath = loader.libraryPath ?? '';
  if (libraryPath === '') return 'ok';
  const refused = [...writable, ...NOT_IMAGE_CONTENT].map(foldedSegments);
  for (const entry of libraryPath.split(/[:;]/)) {
    if (!entry.startsWith('/') || entry.includes('$')) return 'rejected';
    const folded = foldedSegments(entry);
    if (refused.some((base) => atOrUnder(folded, base))) return 'rejected';
  }
  return 'ok';
}

const isObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);

/** Labels of a `Config` object: absent or null is none; anything but a string map is malformed. */
export function parseLabels(config: Record<string, unknown>): { dev: boolean; lang: DevImage | undefined } | undefined {
  const labels = config.Labels ?? {};
  if (!isObject(labels)) return undefined;
  const lang = labels[LANG_LABEL];
  return { dev: labels[DEV_IMAGE_LABEL] === '1', lang: isBuiltinDevImage(lang) ? lang : undefined };
}

/**
 * `docker image inspect --format '{{json .}}'`: only `Id`, `Config.Labels`, `Config.Volumes`, `Config.Env` and
 * `Config.OnBuild`. Malformed → undefined.
 */
export function parseImageFacts(json: string): ImageFacts | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    return undefined;
  }
  if (!isObject(parsed) || typeof parsed.Id !== 'string' || !isObject(parsed.Config)) return undefined;
  const config = parsed.Config;
  const labels = parseLabels(config);
  const volumes = config.Volumes ?? {};
  const env = config.Env ?? [];
  const onBuild = config.OnBuild ?? [];
  if (labels === undefined || !isObject(volumes) || !Array.isArray(env) || !Array.isArray(onBuild)) return undefined;
  return {
    id: parsed.Id,
    ...labels,
    volumes: Object.keys(volumes).length,
    sbuildEnv: env.filter((e) => typeof e !== 'string' || e.startsWith('SBUILD_')).length,
    onBuild: onBuild.length,
    loader: loaderEnv(env),
  };
}

/**
 * A custom image runs when it is a labelled dev image without volumes, `SBUILD_` variables, or loader variables that
 * reach `writable` (`editorWritablePaths` of this start). Its parent's `ONBUILD` already ran when it was built.
 */
export function customImageVerdict(f: ImageFacts | undefined, writable: readonly string[]): 'ok' | 'rejected' {
  return f !== undefined &&
    f.dev &&
    f.lang !== undefined &&
    f.volumes === 0 &&
    f.sbuildEnv === 0 &&
    IMAGE_ID.test(f.id) &&
    loaderEnvVerdict(f.loader, writable) === 'ok'
    ? 'ok'
    : 'rejected';
}

/** The `sbuild.ignoredMaxBytes` setting; anything but an integer in range means the default. */
export function ignoredMaxBytesSetting(value: unknown): number {
  return Number.isInteger(value) && (value as number) >= 0 && (value as number) <= MAX_IGNORED_MAX_BYTES
    ? (value as number)
    : DEFAULT_IGNORED_MAX_BYTES;
}

/**
 * One merged set for every container: the common settings and every language's (languages.ts). Language keys stay
 * inside their extension's namespaces (`languageProblems`), so the merge cannot change another extension.
 */
export function machineSettings(): Record<string, unknown> {
  return Object.assign({}, COMMON_MACHINE_SETTINGS, ...BUILTIN_DEV_IMAGES.map((id) => LANGUAGES[id].settings));
}

/** Fixed `sh -c` script that writes stdin to the editor server's Machine settings (tmpfs, outside /workspace). */
export function machineSettingsScript(k: EditorKind): string {
  const dir = `${serverDir(k)}/data/Machine`;
  return `mkdir -p ${dir} && cat > ${dir}/settings.json`;
}


