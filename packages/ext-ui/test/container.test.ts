import { readFileSync } from 'node:fs';
import { mkdir, mkdtemp, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { DEFAULT_IGNORED_MAX_BYTES, DEV_CACHE_NAMES, MAX_IGNORED_MAX_BYTES, isRepoPath } from '@sbuild/ext-protocol';
import {
  DataDirOverlapError,
  FIXED_PATH,
  ImportPathError,
  UnsupportedDataPathError,
  UnsupportedRepoPathError,
  WATCH_COMMAND,
  WATCH_ENTRYPOINT,
  attachedContainerUri,
  checkDataDirsApart,
  checkImportSource,
  checkMountPaths,
  chooseDevImage,
  containerCheckVerdict,
  containerName,
  containerNameFromAuthority,
  containersExtensionId,
  customImageVerdict,
  editorWritablePaths,
  loaderEnvVerdict,
  dockerRunFailureLog,
  editorKind,
  editorVolumes,
  extensionInListing,
  hostDataDirs,
  ignoredMaxBytesSetting,
  imageTag,
  listExtensionsScript,
  machineSettings,
  mountVerdict,
  HOST_FORWARD_CLEANUP_SCRIPT,
  hostForwardCleanupCount,
  hostForwardCheck,
  HOST_FORWARD_MAX_FAILURES,
  WATCH_NOT_SEEN_LINE,
  WATCH_SEEN_LINE,
  hostForwardResult,
  watchStatus,
  DOT_GIT_ALIAS_CANDIDATES,
  dotGitAliases,
  isDotGitAlias,
  localPortHostVerdict,
  SETUP_ALIVE_SCRIPT,
  containerProxySetting,
  devImageBuildArgs,
  proxyEnvArgs,
  UnsupportedDotGitError,
  devCacheTarget,
  devCacheVolume,
  devCacheVolumeAfterCreate,
  devCacheVolumeVerdict,
  dotGitKind,
  parseImageFacts,
  parseLabels,
  planTargetTmpfs,
  reloadCanceled,
  dataDirsOverlapById,
  resolveDataDirsApart,
  resolveImportSource,
  runArgs,
  serverDir,
} from '../src/container.js';
import runFlags from '../src/run-flags.json';
import manifest from '../package.json';
import { MESSAGE_IDS } from '../src/prompt-ids.js';

const PROJECT = '0123abcd-4567-89ab-cdef-0123456789ab';
const CLONE = '01234567-89ab-4cde-8f01-23456789abcd';
const DRAFTS = 'C:\\Users\\u\\AppData\\Local\\SchrodingerBuild\\drafts\\p\\c';
const IGNORED = 'C:\\Users\\u\\AppData\\Local\\SchrodingerBuild\\ignored\\p\\c';
const OUTBOX = 'C:\\Users\\u\\AppData\\Local\\SchrodingerBuild\\outbox\\p\\c';
const SECCOMP = 'C:\\ext\\resources\\seccomp.json';
const START = 'fedcba98-7654-4321-8fed-cba987654321';
const DATA = { startId: START, draftsPath: DRAFTS, ignoredPath: IGNORED, outboxPath: OUTBOX, seccompProfile: SECCOMP, arch: 'amd64' };
/** What each is for: docs/extension.md "컨테이너의 권한과 작업 수". */
const KEPT_CAPABILITIES = ['AUDIT_WRITE', 'CHOWN', 'DAC_OVERRIDE', 'FOWNER', 'FSETID', 'KILL', 'NET_BIND_SERVICE', 'SETGID', 'SETPCAP', 'SETUID', 'SYS_CHROOT'];

test('attachedContainerUri hex-encodes {"containerName":"/name"} and round-trips through containerNameFromAuthority', () => {
  const name = 'sbuild-0123456789ab';
  // {"containerName":"/sbuild-0123456789ab"} byte by byte
  const hex = '7b22636f6e7461696e65724e616d65223a222f736275696c642d303132333435363738396162227d';
  const uri = attachedContainerUri(name);
  expect(uri).toBe(`vscode-remote://attached-container+${hex}/workspace`);
  expect(containerNameFromAuthority(`attached-container+${hex}`)).toBe(name);

  expect(containerNameFromAuthority('ssh-remote+host')).toBeUndefined();
  expect(containerNameFromAuthority('attached-container+zz')).toBeUndefined();
  expect(containerNameFromAuthority(`attached-container+${Buffer.from('{"containerName":"x"}').toString('hex')}`)).toBeUndefined();
});

// M15 design 5.1, A1: an amd64 user's volumes keep their names to the letter, or the update would download the editor
// server and the extensions again.
test('the editor volumes are one pair per editor and architecture, amd64 under the names it always had', () => {
  expect(editorVolumes('cursor', 'amd64')).toEqual({ bin: 'sbuild-cursor-bin', ext: 'sbuild-cursor-ext' });
  expect(editorVolumes('code', 'amd64')).toEqual({ bin: 'sbuild-code-bin', ext: 'sbuild-code-ext' });
  expect(editorVolumes('cursor', 'arm64')).toEqual({ bin: 'sbuild-cursor-bin-arm64', ext: 'sbuild-cursor-ext-arm64' });
  expect(editorVolumes('code', 'arm64')).toEqual({ bin: 'sbuild-code-bin-arm64', ext: 'sbuild-code-ext-arm64' });
  expect(editorVolumes('code', 'riscv64')).toEqual({ bin: 'sbuild-code-bin-riscv64', ext: 'sbuild-code-ext-riscv64' });
});

test.each(['', 'arm64,x', '../a', 'ARM64', 'arm64\n', 'arm64 '])('the architecture %j names no volume and starts nothing', (arch) => {
  expect(() => editorVolumes('cursor', arch)).toThrow(new TypeError('invalid architecture'));
  expect(() => runArgs({ name: 'n', image: 'i', projectId: PROJECT, cloneId: CLONE, repoPath: '/home/u/r', ...DATA, kind: 'code', arch })).toThrow(new TypeError('invalid architecture'));
});

test('another architecture changes the two editor volumes and nothing else', () => {
  const base = { name: 'n', image: 'i', projectId: PROJECT, cloneId: CLONE, repoPath: '/home/u/r', ...DATA, caches: ['pip' as const] };
  for (const kind of ['cursor', 'code'] as const) {
    const amd64 = runArgs({ ...base, kind });
    const arm64 = runArgs({ ...base, kind, arch: 'arm64' });
    expect(arm64).toHaveLength(amd64.length);
    const changed = arm64.flatMap((arg, i) => (arg === amd64[i] ? [] : [[amd64[i], arg]]));
    const dir = serverDir(kind);
    expect(changed).toEqual([
      [`type=volume,source=sbuild-${kind}-bin,target=${dir}/bin`, `type=volume,source=sbuild-${kind}-bin-arm64,target=${dir}/bin`],
      [`type=volume,source=sbuild-${kind}-ext,target=${dir}/extensions`, `type=volume,source=sbuild-${kind}-ext-arm64,target=${dir}/extensions`],
    ]);
  }
});

test('runArgs matches the fixed layout: pinned watch launch, data mounts, one non-secret env value, no ports', () => {
  const repoPath = 'D:\\Source\\my-repo';
  const args = runArgs({
    name: 'sbuild-0123456789ab',
    image: 'sbuild-dev-go:0.1.0',
    projectId: PROJECT,
    cloneId: CLONE,
    repoPath,
    ...DATA,
    kind: 'cursor',
  });
  expect(args).toEqual([
    'run', '-d',
    '--rm', '--read-only', '--no-healthcheck',
    '--cap-drop', 'ALL',
    ...KEPT_CAPABILITIES.flatMap((name) => ['--cap-add', name]),
    '--security-opt', 'no-new-privileges',
    '--pids-limit', '16384',
    '--ulimit', 'core=1',
    '--tmpfs', '/workspace:exec,size=2g',
    '--tmpfs', '/root:exec,size=2g',
    '--tmpfs', '/tmp:exec,size=1g',
    '--tmpfs', '/run/sbuild:size=1m',
    // Agent host block design 4: the editor reads the watch's status lines with `docker logs`, whatever the engine's default.
    '--log-driver', 'json-file', '--log-opt', 'max-size=1g', '--log-opt', 'max-file=1',
    '--label', 'devcontainer.metadata=[{"remoteUser":"root"}]',
    '--security-opt', `seccomp=${SECCOMP}`,
    '--entrypoint', '/usr/bin/tini',
    '--user', '0:0',
    '-e', 'SBUILD_ALIVE_TIMEOUT_SEC=290',
    '--name', 'sbuild-0123456789ab',
    '--label', 'io.sbuild=1',
    '--label', `io.sbuild.project=${PROJECT}`,
    '--label', `io.sbuild.clone=${CLONE}`,
    '--label', `io.sbuild.start=${START}`,
    '--mount', `type=bind,source=${repoPath},target=/repo,readonly`,
    '--mount', `type=bind,source=${join(repoPath, '.git')},target=/repo/.git,readonly`,
    '--mount', `type=bind,source=${DRAFTS},target=/drafts`,
    '--mount', `type=bind,source=${IGNORED},target=/ignored`,
    '--mount', `type=bind,source=${OUTBOX},target=/outbox`,
    '--mount', 'type=volume,source=sbuild-cursor-bin,target=/root/.cursor-server/bin',
    '--mount', 'type=volume,source=sbuild-cursor-ext,target=/root/.cursor-server/extensions',
    'sbuild-dev-go:0.1.0', '--', '/usr/local/bin/sbuild-watch',
  ]);
  expect(WATCH_ENTRYPOINT).toBe('/usr/bin/tini');
  expect(WATCH_COMMAND).toEqual(['--', '/usr/local/bin/sbuild-watch']);

  const imageId = `sha256:${'a'.repeat(64)}`;
  const code = runArgs({ name: 'n', image: imageId, projectId: PROJECT, cloneId: CLONE, repoPath: '/home/u/r', ...DATA, kind: 'code' });
  expect(code).toContain('type=volume,source=sbuild-code-bin,target=/root/.vscode-server/bin');
  expect(code).toContain('type=volume,source=sbuild-code-ext,target=/root/.vscode-server/extensions');
  expect(code.slice(-3)).toEqual([imageId, '--', '/usr/local/bin/sbuild-watch']);

  for (const list of [args, code]) {
    const envAt = list.flatMap((a, i) => (a === '-e' ? [i] : []));
    expect(envAt).toHaveLength(1);
    expect(list[envAt[0]! + 1]).toBe('SBUILD_ALIVE_TIMEOUT_SEC=290');
  }
  for (const a of [...args, ...code]) {
    expect(['--env', '--env-file', '-p', '--publish', '-P', '--publish-all']).not.toContain(a);
    expect(a.startsWith('--env')).toBe(false);
    expect(a.startsWith('--publish')).toBe(false);
    expect(a).not.toMatch(/(^|[^A-Za-z0-9_-])[A-Za-z0-9_-]{43}([^A-Za-z0-9_-]|$)/);
    expect(a).not.toMatch(/(^|[^A-Za-z0-9+/])[A-Za-z0-9+/]{43}=([^A-Za-z0-9+/=]|$)/);
  }
});

// M5-B2 e2e: WSL pipes every core dump in its VM, containers included, to %TEMP%\wsl-crashes on the host, and the kernel
// ignores RLIMIT_CORE 0 for a pipe. A limit of exactly 1 makes the kernel drop the dump (measured: 0 and the default
// dumped, 1 did not).
// Seccomp plan Task 2: a process could lower its soft limit to 0 and send its dump to the host after all; the profile
// refuses any change of RLIMIT_CORE (docs/operations/plaintext-locations.md).
test('runArgs puts the seccomp profile right after the fixed flags', () => {
  const args = runArgs({ name: 'n', image: 'i', projectId: PROJECT, cloneId: CLONE, repoPath: '/home/u/r', ...DATA, kind: 'code' });
  const n = (runFlags as string[]).length;
  expect(args.slice(0, 2)).toEqual(['run', '-d']);
  expect(args.slice(2, 2 + n)).toEqual(runFlags);
  expect(args.slice(2 + n, 4 + n)).toEqual(['--security-opt', `seccomp=${SECCOMP}`]);
  expect(args.filter((a) => a.startsWith('seccomp='))).toHaveLength(1);
});

// images/test-images.mjs item 15 measures the same in a running container.
test('runArgs drops every capability except the kept ones, forbids new privileges and limits the number of tasks', () => {
  const args = runArgs({ name: 'n', image: 'i', projectId: PROJECT, cloneId: CLONE, repoPath: '/home/u/r', ...DATA, kind: 'code' });
  const options = args.slice(0, args.lastIndexOf('i'));
  const values = (flag: string) => options.flatMap((a, i) => (a === flag ? [options[i + 1]] : []));
  expect(values('--cap-drop')).toEqual(['ALL']);
  expect(values('--cap-add')).toEqual(KEPT_CAPABILITIES);
  expect(values('--security-opt')).toEqual(['no-new-privileges', `seccomp=${SECCOMP}`]);
  expect(values('--pids-limit')).toEqual(['16384']);
  expect(args).not.toContain('--privileged');
});

// M13 design 5.7: the chosen target's caches and writable paths as tmpfs, between the fixed flags and the profile.
test('runArgs adds the target tmpfs after the fixed flags', () => {
  const base = { name: 'n', image: 'i', projectId: PROJECT, cloneId: CLONE, repoPath: '/home/u/r', ...DATA, kind: 'code' as const };
  const n = (runFlags as string[]).length;
  const args = runArgs({ ...base, targetTmpfs: ['/cache/a', '/srv/b'] });
  expect(args.slice(2, 2 + n)).toEqual(runFlags);
  expect(args.slice(2 + n, 6 + n)).toEqual(['--tmpfs', '/cache/a:exec,size=2g', '--tmpfs', '/srv/b:exec,size=2g']);
  expect(args.slice(6 + n, 8 + n)).toEqual(['--security-opt', `seccomp=${SECCOMP}`]);
  // The rest (seccomp, core=1, the watch's entry point) is as without them.
  expect([...args.slice(0, 2 + n), ...args.slice(6 + n)]).toEqual(runArgs(base));
  expect(runArgs({ ...base, targetTmpfs: [] })).toEqual(runArgs(base));
  // Only what planTargetTmpfs gives: no clash, nothing it would leave out, no repeat.
  for (const bad of [['/usr/x'], ['relative'], ['/workspace/x'], ['/root/.cache/x'], ['/tmp/x'], ['/cache/a', '/cache/a'], ['/cache/a:ro']]) {
    expect(() => runArgs({ ...base, targetTmpfs: bad })).toThrow(new TypeError('invalid target tmpfs'));
  }
  expect(() => runArgs({ ...base, caches: ['pip'], targetTmpfs: ['/root/.cache/pip'] })).toThrow(new TypeError('invalid target tmpfs'));
});

test('runArgs keeps a profile path with spaces and Hangul as one argument', () => {
  const profile = 'C:\\Users\\홍 길동\\.cursor\\extensions\\x\\resources\\seccomp.json';
  const base = { name: 'n', image: 'i', projectId: PROJECT, cloneId: CLONE, repoPath: '/home/u/r', ...DATA, kind: 'code' as const };
  expect(runArgs({ ...base, seccompProfile: profile }).filter((a) => a.includes('seccomp.json'))).toEqual([`seccomp=${profile}`]);
  expect(runArgs({ ...base, seccompProfile: '/home/u/.cursor/x/seccomp.json' })).toContain('seccomp=/home/u/.cursor/x/seccomp.json');
});

test('runArgs refuses a relative, unconfined or NUL seccomp path', () => {
  const base = { name: 'n', image: 'i', projectId: PROJECT, cloneId: CLONE, repoPath: '/home/u/r', ...DATA, kind: 'code' as const };
  for (const bad of ['seccomp.json', 'unconfined', '', 'C:\\a\0b\\seccomp.json']) {
    expect(() => runArgs({ ...base, seccompProfile: bad })).toThrow(new TypeError('invalid seccomp profile'));
  }
});

// The container extensions take the login user, and VS Code more extensions, from this label, which an image can carry too.
// Docker keeps the container's own value of a label the image has as well.
test('runArgs sets the container extensions metadata label to the root user alone', () => {
  const base = { name: 'n', image: 'i', projectId: PROJECT, cloneId: CLONE, repoPath: '/home/u/r', ...DATA };
  for (const kind of ['cursor', 'code'] as const) {
    const args = runArgs({ ...base, kind });
    const labels = args.filter((_, i) => args[i - 1] === '--label').filter((label) => label.startsWith('devcontainer.metadata='));
    expect(labels).toHaveLength(1);
    // Cursor reads an array only (anysphere.remote-containers 1.0.42).
    expect(JSON.parse(labels[0]!.slice('devcontainer.metadata='.length))).toEqual([{ remoteUser: 'root' }]);
  }
});

// Docker keeps the output of an image's HEALTHCHECK in the container's state, whatever the log driver.
test('runArgs turns the health check of an image off', () => {
  const args = runArgs({ name: 'n', image: 'i', projectId: PROJECT, cloneId: CLONE, repoPath: '/home/u/r', ...DATA, kind: 'code' });
  expect(args.filter((a) => a.includes('health'))).toEqual(['--no-healthcheck']);
  // An option of `docker run`, so before the image.
  expect(args.indexOf('--no-healthcheck')).toBeLessThan(args.indexOf('i'));
});

test('runArgs sets the core size limit to 1 so a crashing process leaves no dump on the host', () => {
  const args = runArgs({ name: 'n', image: 'i', projectId: PROJECT, cloneId: CLONE, repoPath: '/home/u/r', ...DATA, kind: 'code' });
  const at = args.flatMap((a, i) => (a === '--ulimit' ? [i] : []));
  expect(at).toHaveLength(1);
  expect(args[at[0]! + 1]).toBe('core=1');
  expect(at[0]!).toBeLessThan(args.indexOf('i'));
});

// M3-B final review: on a case-insensitive host (NTFS, APFS) /repo/.GIT, /repo/.Git or the 8.3 name GIT~1 reached the
// host .git through the writable /repo mount (measured: writes and a config rewrite succeeded).
test('isDotGitAlias accepts the case variants of .git and of its 8.3 names, nothing else', () => {
  for (const n of ['.GIT', '.Git', '.gIt', '.giT', '.gIT', '.GiT', '.GIt', 'GIT~1', 'git~1', 'Git~2', 'GIT~9']) expect(isDotGitAlias(n)).toBe(true);
  // Grok review: the host folds git~1 onto GIT~1 too, and the number can go past 4.
  for (const n of ['.git', 'git', '.git.', '.git ', '.gıt', 'GIT~10', 'GIT~0', 'GITX~1', '.GIT/x', '../.GIT', '']) expect(isDotGitAlias(n)).toBe(false);
  expect(DOT_GIT_ALIAS_CANDIDATES).toHaveLength(7 + 9 * 8);
});

test('the paths of git states and histories refuse the same other names of .git as the mounts', () => {
  for (const name of DOT_GIT_ALIAS_CANDIDATES) {
    expect(isRepoPath(name), name).toBe(false);
    expect(isRepoPath(`a/${name}/config`), name).toBe(false);
  }
  for (const name of ['git', 'git~', 'git~0', 'GIT~10', 'GITX~1', '.gıt', '.github']) {
    expect(isDotGitAlias(name), name).toBe(false);
    expect(isRepoPath(name), name).toBe(true);
  }
});

test('runArgs mounts every .git alias read-only, like .git itself', () => {
  const base = { name: 'n', image: 'i', projectId: PROJECT, cloneId: CLONE, repoPath: '/home/u/r', ...DATA, kind: 'cursor' as const };
  const args = runArgs({ ...base, dotGitAliases: ['.GIT', 'GIT~1'] });
  const mounts = args.filter((a, i) => args[i - 1] === '--mount');
  for (const target of ['/repo/.git', '/repo/.GIT', '/repo/GIT~1']) {
    expect(mounts).toContain(`type=bind,source=${join('/home/u/r', '.git')},target=${target},readonly`);
  }
  expect(() => runArgs({ ...base, dotGitAliases: ['.github'] })).toThrow(TypeError);
  expect(() => runArgs({ ...base, dotGitAliases: ['../x'] })).toThrow(TypeError);
  // No aliases (a case-sensitive host): only the one .git mount.
  expect(runArgs(base).filter((a) => a.includes(',target=/repo/') && a.endsWith(',readonly'))).toHaveLength(1);
});

test('dotGitAliases keeps only the candidates the host resolves to the same .git', async () => {
  const id = { '.git': [1n, 7n], '.GIT': [1n, 7n], '.Git': [1n, 7n], 'GIT~1': [1n, 7n], 'GIT~2': [1n, 8n] } as Record<string, [bigint, bigint]>;
  const statOf = async (p: string) => {
    const key = p.replace(/^.*[\\/]/, '');
    const hit = id[key];
    if (hit === undefined) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    return { dev: hit[0], ino: hit[1] };
  };
  expect(await dotGitAliases('/home/u/r', statOf)).toEqual(['.Git', '.GIT', 'GIT~1']);
  // A file ID of 0 (some file systems) proves nothing: every candidate that exists is mounted read-only then.
  const zero = async (p: string) => {
    const key = p.replace(/^.*[\\/]/, '');
    if (key === '.git' || key === '.GIT' || key === 'GIT~2') return { dev: 1n, ino: 0n };
    throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
  };
  expect(await dotGitAliases('/home/u/r', zero)).toEqual(['.GIT', 'GIT~2']);
  // A case-sensitive host resolves none of them; a missing .git gives none.
  expect(await dotGitAliases('/home/u/r', async (p) => (p.endsWith('/.git') ? { dev: 1n, ino: 7n } : Promise.reject(new Error('ENOENT'))))).toEqual([]);
  expect(await dotGitAliases('/home/u/r', async () => Promise.reject(new Error('ENOENT')))).toEqual([]);
});

test('runArgs rejects a repoPath with a comma or a double quote', () => {
  const base = { name: 'n', image: 'i', projectId: PROJECT, cloneId: CLONE, ...DATA, kind: 'cursor' as const };
  expect(() => runArgs({ ...base, repoPath: 'D:\\a,b\\repo' })).toThrow(UnsupportedRepoPathError);
  expect(() => runArgs({ ...base, repoPath: 'D:\\a"b\\repo' })).toThrow(UnsupportedRepoPathError);
  expect(() => runArgs({ ...base, repoPath: '/home/u/a\nb' })).toThrow(UnsupportedRepoPathError);
  expect(() => runArgs({ ...base, repoPath: '/home/u/a\tb' })).toThrow(UnsupportedRepoPathError);
  expect(() => runArgs({ ...base, repoPath: 'D:\\a b\\repo' })).not.toThrow();
});

test('runArgs rejects a data folder with a comma, a double quote or a line break', () => {
  const base = { name: 'n', image: 'i', projectId: PROJECT, cloneId: CLONE, startId: START, repoPath: 'D:\\r', kind: 'cursor' as const, seccompProfile: SECCOMP, arch: 'amd64' };
  for (const bad of ['C:\\a,b\\d', 'C:\\a"b\\d', 'C:\\a\nb\\d']) {
    expect(() => runArgs({ ...base, draftsPath: bad, ignoredPath: IGNORED, outboxPath: OUTBOX })).toThrow(UnsupportedDataPathError);
    expect(() => runArgs({ ...base, draftsPath: DRAFTS, ignoredPath: bad, outboxPath: OUTBOX })).toThrow(UnsupportedDataPathError);
  }
});

test('runArgs mounts the outbox at /outbox and checks its path like the others', () => {
  const base = { name: 'n', image: 'i', projectId: PROJECT, cloneId: CLONE, repoPath: 'D:\\r', ...DATA, kind: 'cursor' as const };
  const args = runArgs(base);
  const mounts = args.filter((a, i) => args[i - 1] === '--mount');
  // Writable (the engine writes ciphertext there), right after /ignored.
  const at = mounts.indexOf(`type=bind,source=${OUTBOX},target=/outbox`);
  expect(at).toBeGreaterThan(0);
  expect(mounts[at - 1]).toBe(`type=bind,source=${IGNORED},target=/ignored`);
  expect(mounts.filter((m) => m.includes('target=/outbox'))).toHaveLength(1);
  for (const bad of ['C:\\a,b\\o', 'C:\\a"b\\o', 'C:\\a\nb\\o']) {
    expect(() => runArgs({ ...base, outboxPath: bad })).toThrow(UnsupportedDataPathError);
    expect(() => checkMountPaths({ repoPath: 'D:\\r', draftsPath: DRAFTS, ignoredPath: IGNORED, outboxPath: bad })).toThrow(UnsupportedDataPathError);
  }
});

test('checkDataDirsApart refuses a data folder inside the clone, the clone inside a data folder, and a case-only difference', () => {
  const apart = (repoPath: string, dataDirs: string[], pathStyle: 'win32' | 'posix') => {
    try {
      checkDataDirsApart({ repoPath, dataDirs, pathStyle });
      return 'ok';
    } catch (err) {
      return err instanceof DataDirOverlapError ? 'overlap' : 'other';
    }
  };
  expect(apart('D:\\Source\\r', [DRAFTS, IGNORED, OUTBOX], 'win32')).toBe('ok');
  // A sibling whose name starts with the clone's name is apart.
  expect(apart('D:\\Source\\r', ['D:\\Source\\r2\\outbox'], 'win32')).toBe('ok');
  expect(apart('D:\\Source\\r', [DRAFTS, 'D:\\Source\\r\\x\\outbox'], 'win32')).toBe('overlap');
  expect(apart('D:\\Source\\r', ['D:\\Source\\r'], 'win32')).toBe('overlap');
  expect(apart('C:\\Users\\u\\AppData\\Local\\SchrodingerBuild\\outbox\\p\\c\\clone', [OUTBOX], 'win32')).toBe('overlap');
  expect(apart('C:\\Users\\u\\AppData', [OUTBOX], 'win32')).toBe('overlap');
  expect(apart('d:\\source\\R', ['D:\\Source\\r\\outbox'], 'win32')).toBe('overlap');
  expect(apart('D:/Source/r/', ['D:\\Source\\x\\..\\r\\o'], 'win32')).toBe('overlap');
  expect(apart('/home/u/r', ['/home/u/.local/share/SchrodingerBuild/outbox/p/c'], 'posix')).toBe('ok');
  expect(apart('/home/u/r', ['/home/u/r/.local/outbox'], 'posix')).toBe('overlap');
  expect(apart('/home/u/R', ['/home/u/r/outbox'], 'posix')).toBe('overlap');
  expect(apart('/home/u/.local/share/SchrodingerBuild/drafts/p/c/r', ['/home/u/.local/share/SchrodingerBuild/drafts/p/c'], 'posix')).toBe('overlap');
});

test.runIf(process.platform === 'win32')('resolveDataDirsApart refuses an overlap through a junction', async () => {
  const base = await mkdtemp(join(tmpdir(), 'sbuild-ui-data-'));
  try {
    const repo = join(base, 'repo');
    await mkdir(join(repo, 'inner'), { recursive: true });
    await mkdir(join(base, 'data'));
    await symlink(join(repo, 'inner'), join(base, 'data', 'outbox'), 'junction');
    await expect(resolveDataDirsApart({ repoPath: repo, dataDirs: [join(base, 'data')] })).resolves.toBeUndefined();
    await expect(resolveDataDirsApart({ repoPath: repo, dataDirs: [join(base, 'data', 'outbox')] })).rejects.toBeInstanceOf(DataDirOverlapError);
    // A link to the clone itself is the same folder.
    await symlink(repo, join(base, 'data', 'drafts'), 'junction');
    await expect(resolveDataDirsApart({ repoPath: repo, dataDirs: [join(base, 'data', 'drafts')] })).rejects.toBeInstanceOf(DataDirOverlapError);
    // A folder that does not resolve is not taken as apart.
    await expect(resolveDataDirsApart({ repoPath: repo, dataDirs: [join(base, 'nothing')] })).rejects.toThrow();
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test.skipIf(process.platform === 'win32')('resolveDataDirsApart refuses an overlap through a symlink', async () => {
  const base = await mkdtemp(join(tmpdir(), 'sbuild-ui-data-'));
  try {
    const repo = join(base, 'repo');
    await mkdir(join(repo, 'inner'), { recursive: true });
    await mkdir(join(base, 'data'));
    await symlink(join(repo, 'inner'), join(base, 'data', 'outbox'));
    await expect(resolveDataDirsApart({ repoPath: repo, dataDirs: [join(base, 'data')] })).resolves.toBeUndefined();
    await expect(resolveDataDirsApart({ repoPath: repo, dataDirs: [join(base, 'data', 'outbox')] })).rejects.toBeInstanceOf(DataDirOverlapError);
    // The clone reached through a link to a folder above it.
    await symlink(base, join(base, 'data', 'up'));
    await expect(resolveDataDirsApart({ repoPath: join(base, 'data', 'up', 'repo'), dataDirs: [join(repo, 'inner')] })).rejects.toBeInstanceOf(
      DataDirOverlapError,
    );
    await expect(resolveDataDirsApart({ repoPath: repo, dataDirs: [join(base, 'nothing')] })).rejects.toThrow();
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test('dataDirsOverlapById finds a data folder that is the clone, holds it or sits in it under another spelling', async () => {
  // `\\localhost\c$\…` and `C:\…` name one folder; only the file IDs say so.
  const ids: Record<string, bigint> = {
    'C:\\d': 1n,
    'C:\\d\\outbox': 2n,
    'C:\\d\\outbox\\c': 3n,
    'C:\\d\\drafts': 4n,
    '\\\\localhost\\c$\\d': 1n,
    '\\\\localhost\\c$\\d\\outbox': 2n,
    '\\\\localhost\\c$\\d\\outbox\\c': 3n,
    '\\\\localhost\\c$\\d\\outbox\\c\\proj': 5n,
    'C:\\zero': 0n,
    'C:\\zero\\x': 0n,
  };
  const statOf = async (path: string) => {
    const ino = ids[path];
    if (ino === undefined) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    return { dev: 7n, ino };
  };
  const check = (repoPath: string, dataDir: string) => dataDirsOverlapById({ repoPath, dataDirs: [dataDir], pathStyle: 'win32', statOf });
  // The clone inside the outbox, through the UNC spelling.
  expect(await check('\\\\localhost\\c$\\d\\outbox\\c\\proj', 'C:\\d\\outbox\\c')).toBe(true);
  // The outbox inside the clone, and the same folder.
  expect(await check('\\\\localhost\\c$\\d', 'C:\\d\\outbox')).toBe(true);
  expect(await check('\\\\localhost\\c$\\d\\outbox', 'C:\\d\\outbox')).toBe(true);
  // Apart.
  expect(await check('\\\\localhost\\c$\\d\\outbox\\c\\proj', 'C:\\d\\drafts')).toBe(false);
  // A file ID of 0 says nothing.
  expect(await check('C:\\zero\\x', 'C:\\zero')).toBe(false);
});

test.runIf(process.platform === 'win32')('resolveDataDirsApart refuses a clone reached through \\\\localhost inside a data folder', async (ctx) => {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'sbuild-ui-data-')));
  try {
    const data = join(base, 'outbox');
    await mkdir(join(data, 'proj'), { recursive: true });
    const unc = `\\\\localhost\\${base[0]!.toLowerCase()}$${join(data, 'proj').slice(2)}`;
    if (!(await stat(unc).then(() => true, () => false))) ctx.skip('the administrative share of this drive is not reachable through localhost');
    await expect(resolveDataDirsApart({ repoPath: unc, dataDirs: [data] })).rejects.toBeInstanceOf(DataDirOverlapError);
    await mkdir(join(base, 'drafts'));
    await expect(resolveDataDirsApart({ repoPath: unc, dataDirs: [join(base, 'drafts')] })).resolves.toBeUndefined();
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test('the UI repo apply command is contributed and hidden from the command palette', () => {
  const contributes = manifest.contributes as {
    commands: Array<{ command: string }>;
    menus?: { commandPalette?: Array<{ command: string; when?: string }> };
  };
  expect(contributes.commands.map((c) => c.command)).toContain('sbuild.ui.repo.apply');
  expect(contributes.menus?.commandPalette ?? []).toContainEqual({ command: 'sbuild.ui.repo.apply', when: 'false' });
});

test('dataDirOverlap is a known message id', () => {
  expect(MESSAGE_IDS as readonly string[]).toContain('dataDirOverlap');
});

test('repoMountUnsafe is a known message id', () => {
  expect(MESSAGE_IDS as readonly string[]).toContain('repoMountUnsafe');
});

// M7 Task 9: `docker container inspect --format '{{json .Mounts}}'` entries, as Docker writes them.
const inspectedMount = (destination: string, rw: unknown, type = 'bind', source = `/run/desktop/mnt/host/c/data${destination}`) => ({
  Type: type,
  Source: source,
  Destination: destination,
  Mode: '',
  RW: rw,
  Propagation: 'rprivate',
});
const mountsJson = (...entries: unknown[]) => `${JSON.stringify(entries)}\n`;

test('mountVerdict is ok only for a read-only /repo with /outbox present', () => {
  expect(
    mountVerdict(
      mountsJson(
        inspectedMount('/repo', false),
        inspectedMount('/repo/.git', false),
        inspectedMount('/drafts', true),
        inspectedMount('/outbox', true),
        inspectedMount('/root/.cursor-server/bin', true, 'volume'),
      ),
    ),
  ).toBe('ok');
});

test('mountVerdict reads a writable /repo, a missing /outbox and unparsable output as not ok', () => {
  expect(mountVerdict(mountsJson(inspectedMount('/repo', true), inspectedMount('/outbox', true)))).toBe('repo-writable');
  // RW must be exactly false.
  for (const rw of [undefined, 'false', 0, null]) {
    expect(mountVerdict(mountsJson(inspectedMount('/repo', rw), inspectedMount('/outbox', true)))).toBe('repo-writable');
  }
  expect(mountVerdict(mountsJson(inspectedMount('/repo', false), inspectedMount('/repo/.git', false)))).toBe('no-outbox');
  // No /repo, or two of them: not what runArgs made.
  expect(mountVerdict(mountsJson(inspectedMount('/outbox', true)))).toBe('unreadable');
  expect(mountVerdict(mountsJson(inspectedMount('/repo', false), inspectedMount('/repo', true), inspectedMount('/outbox', true)))).toBe(
    'unreadable',
  );
  for (const text of ['', 'not json', 'null', '{}', '[1]', '[null]', '[{"Destination":5,"RW":false}]']) {
    expect(mountVerdict(text)).toBe('unreadable');
  }
});

test('mountVerdict wants every mount at or under /repo read-only, read the way the kernel resolves its target', () => {
  const ok = [inspectedMount('/repo', false), inspectedMount('/outbox', true)];
  // A writable mount over the clone's .git (or one of its other names) is a writable part of the clone.
  for (const child of ['/repo/.git', '/repo/.GIT', '/repo/GIT~1', '/repo/sub']) {
    expect(mountVerdict(mountsJson(...ok, inspectedMount(child, true)))).toBe('repo-writable');
    expect(mountVerdict(mountsJson(...ok, inspectedMount(child, undefined)))).toBe('repo-writable');
  }
  expect(mountVerdict(mountsJson(...ok, inspectedMount('/repository', true)))).toBe('ok');
  // Docker stores a cleaned target; one it did not clean is read as the same folder.
  expect(mountVerdict(mountsJson(inspectedMount('//repo', true), inspectedMount('/outbox', true)))).toBe('repo-writable');
  expect(mountVerdict(mountsJson(...ok, inspectedMount('/repo/sub/../.git/', true)))).toBe('repo-writable');
  expect(mountVerdict(mountsJson(...ok, inspectedMount('/repo/', true)))).toBe('unreadable');
  expect(mountVerdict(mountsJson(inspectedMount('/repo/.', false), inspectedMount('/outbox/', true)))).toBe('ok');
  // Not a target Docker makes, the root, or a second /outbox: not what runArgs made.
  expect(mountVerdict(mountsJson(...ok, inspectedMount('repo/x', true)))).toBe('unreadable');
  for (const root of ['/', '//', '/repo/..']) expect(mountVerdict(mountsJson(...ok, inspectedMount(root, false)))).toBe('unreadable');
  expect(mountVerdict(mountsJson(...ok, inspectedMount('/outbox', true)))).toBe('unreadable');
});

test('mountVerdict wants no writable mount elsewhere whose source is the clone, inside it or holds it', () => {
  const clone = '/run/desktop/mnt/host/c/Users/u/work/app';
  const repo = inspectedMount('/repo', false, 'bind', clone);
  const outbox = inspectedMount('/outbox', true);
  for (const source of [clone, `${clone}/`, `${clone}/src`, '/run/desktop/mnt/host/c/Users/u/work', '/']) {
    expect(mountVerdict(mountsJson(repo, outbox, inspectedMount('/drafts', true, 'bind', source)))).toBe('repo-writable');
  }
  // Case is not trusted: the clone's host (Windows, macOS) does not tell /APP from /app.
  expect(mountVerdict(mountsJson(repo, outbox, inspectedMount('/drafts', true, 'bind', `${clone.toUpperCase()}/src`)))).toBe('repo-writable');
  // Docker Desktop on Windows writes the host path as given (measured 2026-12-15).
  const winRepo = inspectedMount('/repo', false, 'bind', 'C:\\Users\\u\\work\\app');
  const winData = 'C:\\Users\\u\\AppData\\Local\\SchrodingerBuild\\drafts\\p\\c';
  expect(mountVerdict(mountsJson(winRepo, outbox, inspectedMount('/drafts', true, 'bind', 'c:\\users\\u\\work\\APP\\src')))).toBe('repo-writable');
  expect(mountVerdict(mountsJson(winRepo, outbox, inspectedMount('/drafts', true, 'bind', winData)))).toBe('ok');
  // Read-only, a sibling with a longer name, or no source (tmpfs): fine.
  for (const other of [
    inspectedMount('/src', false, 'bind', clone),
    inspectedMount('/drafts', true, 'bind', `${clone}-drafts`),
    inspectedMount('/workspace', true, 'tmpfs', ''),
  ]) {
    expect(mountVerdict(mountsJson(repo, outbox, other))).toBe('ok');
  }
});

// runArgs checks the import source with the host's own path rules.
const WIN = process.platform === 'win32';
const HOST_REPO = WIN ? 'D:\\Source\\new-repo' : '/src/new-repo';
const HOST_IMPORT = WIN ? 'D:\\old code\\app' : '/old code/app';

test('runArgs with importPath adds one read-only bind of the source at /import and nothing else', () => {
  const base = { name: 'n', image: 'i', projectId: PROJECT, cloneId: CLONE, repoPath: HOST_REPO, ...DATA, kind: 'cursor' as const };
  const plain = runArgs(base);
  const withImport = runArgs({ ...base, importPath: HOST_IMPORT });
  const mount = `type=bind,source=${HOST_IMPORT},target=/import,readonly`;
  expect(withImport.filter((a) => a.includes('/import'))).toEqual([mount]);
  const at = withImport.indexOf(mount);
  expect(withImport[at - 1]).toBe('--mount');
  expect([...withImport.slice(0, at - 1), ...withImport.slice(at + 1)]).toEqual(plain);
  expect(runArgs({ ...base, importPath: undefined })).toEqual(plain);
});

test('runArgs mounts only a source that is already in checked form', () => {
  const base = { name: 'n', image: 'i', projectId: PROJECT, cloneId: CLONE, repoPath: HOST_REPO, ...DATA, kind: 'cursor' as const };
  const unresolved = WIN ? 'D:\\old code\\x\\..\\app' : '/old code/x/../app';
  expect(() => runArgs({ ...base, importPath: unresolved })).toThrow(ImportPathError);
  expect(() => runArgs({ ...base, importPath: `${HOST_IMPORT}${WIN ? '\\' : '/'}` })).toThrow(ImportPathError);
});

test('runArgs rejects an importPath with a comma, a double quote or a control character', () => {
  const base = { name: 'n', image: 'i', projectId: PROJECT, cloneId: CLONE, repoPath: 'D:\\r', ...DATA, kind: 'cursor' as const };
  for (const bad of ['D:\\a,b', 'D:\\a"b', 'D:\\a\nb', 'D:\\a\x01b']) {
    const err = (() => {
      try {
        runArgs({ ...base, importPath: bad });
      } catch (e) {
        return e;
      }
      return undefined;
    })();
    expect(err).toBeInstanceOf(ImportPathError);
    expect((err as ImportPathError).code).toBe('unsafe');
    expect((err as Error).message).not.toContain(bad);
  }
  expect(() => runArgs({ ...base, importPath: 'D:\\r\\sub' })).toThrow(ImportPathError);
});

function importCode(source: string, repoPath: string, pathStyle: 'win32' | 'posix'): string {
  try {
    checkImportSource({ source, repoPath, pathStyle });
    return 'ok';
  } catch (err) {
    if (err instanceof ImportPathError) return err.code;
    throw err;
  }
}

test('checkImportSource (Windows): drive or UNC path, safe characters, and neither the clone nor inside or around it', () => {
  const code = (source: string, repoPath = 'D:\\Source\\new-repo') => importCode(source, repoPath, 'win32');
  expect(code('D:\\old\\app')).toBe('ok');
  expect(code('D:\\Source\\new-repo-old')).toBe('ok');
  expect(code('E:/old/app')).toBe('ok');
  expect(code('\\\\server\\share\\old')).toBe('ok');
  expect(code('old\\app')).toBe('relative');
  expect(code('.\\app')).toBe('relative');
  expect(code('')).toBe('relative');
  expect(code('D:old')).toBe('relative');
  expect(code('/')).toBe('relative');
  expect(code('\\old\\app')).toBe('relative');
  expect(code('D:\\a,b')).toBe('unsafe');
  expect(code('D:\\Source\\new-repo')).toBe('overlap');
  expect(code('d:/source/NEW-REPO/')).toBe('overlap');
  expect(code('D:\\Source\\new-repo\\vendor')).toBe('overlap');
  expect(code('D:\\Source')).toBe('overlap');
  expect(code('D:\\')).toBe('overlap');
});

test('checkImportSource (Windows) resolves dot segments and rejects device paths and names Windows would trim', () => {
  const code = (source: string) => importCode(source, 'D:\\Source\\new-repo', 'win32');
  expect(code('D:\\Source\\x\\..\\new-repo')).toBe('overlap');
  expect(code('D:\\Source\\.\\new-repo\\sub')).toBe('overlap');
  expect(code('D:\\Source\\new-repo.')).toBe('unsupported');
  expect(code('D:\\Source\\new-repo ')).toBe('unsupported');
  expect(code('D:\\old.\\app')).toBe('unsupported');
  expect(code('\\\\?\\D:\\Source\\new-repo')).toBe('unsupported');
  expect(code('\\\\?\\D:\\old')).toBe('unsupported');
  expect(code('\\\\.\\D:\\old')).toBe('unsupported');
  expect(code('//?/D:/old')).toBe('unsupported');
  expect(code('\\\\?\\UNC\\server\\share')).toBe('unsupported');
  expect(code('D:\\old\\.hidden')).toBe('ok');
  expect(code('D:\\old\\..\\app')).toBe('ok');
});

test('checkImportSource returns the resolved form and accepts it again unchanged', () => {
  const win = checkImportSource({ source: 'D:\\old\\x\\..\\app\\', repoPath: 'D:\\Source\\new-repo', pathStyle: 'win32' });
  expect(win).toBe('D:\\old\\app');
  expect(checkImportSource({ source: win, repoPath: 'D:\\Source\\new-repo', pathStyle: 'win32' })).toBe(win);
  expect(checkImportSource({ source: 'E:/old/app', repoPath: 'D:\\r', pathStyle: 'win32' })).toBe('E:\\old\\app');
  expect(checkImportSource({ source: '/home/u/x/../old/', repoPath: '/home/u/new', pathStyle: 'posix' })).toBe('/home/u/old');
});

test('resolveImportSource checks again with links resolved: a link into the clone is overlap, a file or nothing is missing', async () => {
  const base = await mkdtemp(join(tmpdir(), 'sbuild-ui-import-'));
  try {
    const repo = join(base, 'repo');
    const old = join(base, 'old');
    await mkdir(join(repo, 'inner'), { recursive: true });
    await mkdir(old);
    await writeFile(join(base, 'file.txt'), 'x');
    // A junction needs no admin rights on Windows; elsewhere the type is ignored.
    await symlink(join(repo, 'inner'), join(base, 'link-into-repo'), 'junction');
    await symlink(old, join(base, 'link-to-old'), 'junction');

    expect(await resolveImportSource({ source: old, repoPath: repo })).toBe(await realpath(old));
    expect(await resolveImportSource({ source: join(base, 'link-to-old'), repoPath: repo })).toBe(await realpath(old));
    const code = (source: string) =>
      resolveImportSource({ source, repoPath: repo }).then(
        () => 'ok',
        (err: unknown) => (err instanceof ImportPathError ? err.code : 'other'),
      );
    expect(await code(join(base, 'link-into-repo'))).toBe('overlap');
    expect(await code(join(base, 'file.txt'))).toBe('missing');
    expect(await code(join(base, 'nothing'))).toBe('missing');
    expect(await code(join(repo, 'inner'))).toBe('overlap');
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test('checkImportSource (POSIX): absolute only, dot segments resolved', () => {
  const code = (source: string, repoPath = '/home/u/new') => importCode(source, repoPath, 'posix');
  expect(code('/home/u/old')).toBe('ok');
  expect(code('/home/u/old.')).toBe('ok');
  expect(code('old')).toBe('relative');
  expect(code('C:\\old')).toBe('relative');
  expect(code('/home/u/new/sub')).toBe('overlap');
  expect(code('/home/u/x/../new')).toBe('overlap');
  expect(code('/home/u/./new/sub')).toBe('overlap');
  expect(code('/home')).toBe('overlap');
  expect(code('/')).toBe('overlap');
});

// Docker's own text names folders of this host, and those hold the user name: the log gets fixed words only.
const DAEMON = 'docker: Error response from daemon: ';
const HELP = "\n\nRun 'docker run --help' for more information\n";
const runLog = (stderr: string, code = 125) => dockerRunFailureLog({ code, stderr, custom: false, importing: false });
const MOUNT_REASON = 'docker run exited 125: a folder to mount is missing or not shared with Docker';

test('a failed mount is logged in fixed words, whichever mount and whichever form of its path Docker names', () => {
  const data = (kind: string) => ['Users', '홍 길동', 'AppData', 'Local', 'SchrodingerBuild', kind, PROJECT, CLONE];
  const mounts = [['work', '내 저장소'], ['work', '내 저장소', '.git'], data('drafts'), data('ignored'), data('outbox')];
  for (const parts of mounts) {
    const tail = parts.join('/');
    for (const path of ['C:\\' + parts.join('\\'), 'C:/' + tail, '/c/' + tail, '/mnt/c/' + tail, '/run/desktop/mnt/host/c/' + tail, '/host_mnt/c/' + tail]) {
      const said = [
        `invalid mount config for type "bind": bind source path does not exist: ${path}`,
        `Mounts denied: \nThe path ${path} is not shared from the host and is not known to Docker.`,
        `error while creating mount source path '${path}': mkdir ${path}: file exists`,
        `failed to create task for container: runc create failed: error mounting "/run/desktop/mnt/host/c/${tail}" to rootfs at "/repo": not a directory`,
      ];
      // Docker Desktop 29 tries to make a missing Windows source itself.
      if (path.includes(':')) said.push(`mkdir ${path}: Access is denied.`, `mkdir ${path}: The system cannot find the path specified.`);
      for (const line of said) expect(runLog(DAEMON + line + HELP), line).toBe(MOUNT_REASON);
    }
  }
});

test('a clone on a network or WSL path that Docker cannot mount is the same reason', () => {
  const said = [
    DAEMON + '\\\\server\\share\\홍 길동 is not a valid Windows path',
    DAEMON + 'accessing specified distro mount service: stat /run/guest-services/distro-services/ubuntu.sock: no such file or directory',
  ];
  for (const line of said) expect(runLog(line + HELP), line).toBe(MOUNT_REASON);
});

test('the other docker failures a user can act on have fixed words too', () => {
  const pipe = 'npipe:////./pipe/dockerDesktopLinuxEngine';
  const cases: Array<[stderr: string, reason: string]> = [
    [`failed to connect to the docker API at ${pipe}; check if the path is correct and if the daemon is running: open //./pipe/x`, 'Docker is not reachable'],
    ['error during connect: Get "http://127.0.0.1:1/_ping": dial tcp 127.0.0.1:1: connection refused', 'Docker is not reachable'],
    ['docker: Cannot connect to the Docker daemon at unix:///var/run/docker.sock. Is the docker daemon running?', 'Docker is not reachable'],
    [DAEMON + 'mkdir /var/lib/docker/overlay2/x: no space left on device', 'no space left for Docker'],
    // A full disk, not a missing mount source.
    [DAEMON + 'mkdir C:\\Users\\홍 길동\\x: There is not enough space on the disk.', 'no space left for Docker'],
    [
      DAEMON + `Conflict. The container name "/sbuild-0123456789ab" is already in use by container "${'1'.repeat(64)}". You have to remove (or rename) that container.`,
      'the container name is in use',
    ],
    [DAEMON + 'ports are not available: exposing port TCP 127.0.0.1:135 -> 127.0.0.1:0: listen tcp4 127.0.0.1:135: bind: An attempt', 'a port is in use or not allowed'],
    [DAEMON + 'driver failed: Bind for 0.0.0.0:80 failed: port is already allocated', 'a port is in use or not allowed'],
    [DAEMON + 'Minimum memory limit allowed is 6MB', 'not enough memory'],
    [DAEMON + 'OCI runtime create failed: fork/exec /proc/self/exe: cannot allocate memory', 'not enough memory'],
    ['docker: opening seccomp profile (C:\\Users\\홍 길동\\x\\seccomp.json) failed: open C:\\Users\\홍 길동\\x\\seccomp.json: gone', 'the seccomp profile could not be read'],
  ];
  for (const [stderr, reason] of cases) expect(runLog(stderr + HELP), stderr).toBe(`docker run exited 125: ${reason}`);
});

test('a docker failure without known words is logged as its exit code', () => {
  expect(runLog(DAEMON + 'boom at C:\\Users\\홍 길동\\x and /run/desktop/mnt/host/c/Users/홍 길동/x' + HELP)).toBe('docker run exited 125');
  // Not a mount: a program the image lacks.
  expect(runLog(DAEMON + 'exec: "/usr/bin/tini": stat /usr/bin/tini: no such file or directory' + HELP, 127)).toBe('docker run exited 127');
  // Docker could not be started, or was stopped at the time limit.
  expect(runLog('', -1)).toBe('docker run exited -1');
});

test('dockerRunFailureLog gives a custom image or an import source the exit code only', () => {
  const stderr = DAEMON + 'invalid mount config for type "bind": bind source path does not exist: D:\\old code\\app';
  expect(dockerRunFailureLog({ code: 125, stderr, custom: false, importing: true })).toBe('docker run exited 125');
  expect(dockerRunFailureLog({ code: 125, stderr, custom: true, importing: false })).toBe('docker run exited 125');
  expect(dockerRunFailureLog({ code: 125, stderr, custom: true, importing: true })).toBe('docker run exited 125');
});

test('the rekey and import commands are contributed', () => {
  const commands = manifest.contributes.commands.map((c) => c.command);
  expect(commands).toContain('sbuild.rekey');
  expect(commands).toContain('sbuild.importCode');
});

test('runArgs rejects an image that could read as a docker option', () => {
  const base = { name: 'n', projectId: PROJECT, cloneId: CLONE, repoPath: 'D:\\r', ...DATA, kind: 'cursor' as const };
  expect(() => runArgs({ ...base, image: '--privileged' })).toThrow(TypeError);
  expect(() => runArgs({ ...base, image: '' })).toThrow(TypeError);
});

test('checkMountPaths names the path that failed', () => {
  expect(() => checkMountPaths({ repoPath: 'D:\\r', ...DATA })).not.toThrow();
  expect(() => checkMountPaths({ repoPath: 'D:\\a,b', ...DATA })).toThrow(UnsupportedRepoPathError);
  expect(() => checkMountPaths({ repoPath: 'D:\\r', ...DATA, draftsPath: 'C:\\a"b' })).toThrow(UnsupportedDataPathError);
  expect(() => checkMountPaths({ repoPath: 'D:\\r', ...DATA, ignoredPath: 'C:\\a\x01b' })).toThrow(UnsupportedDataPathError);
  expect(() => checkMountPaths({ repoPath: 'D:\\r', ...DATA, outboxPath: 'C:\\a\x01b' })).toThrow(UnsupportedDataPathError);
  // The repo path is checked first.
  expect(() => checkMountPaths({ repoPath: 'D:\\a,b', ...DATA, draftsPath: 'C:\\a,b' })).toThrow(UnsupportedRepoPathError);
});

test('hostDataDirs returns an outbox folder beside drafts and ignored', () => {
  const dirs = hostDataDirs({ projectId: PROJECT, cloneId: CLONE, home: '/home/u' });
  expect(Object.keys(dirs).sort()).toEqual(['drafts', 'ignored', 'outbox']);
  expect(dirs.outbox).toBe(join(dirs.drafts, '..', '..', '..', 'outbox', PROJECT, CLONE));
});

test('hostDataDirs is <LOCALAPPDATA or ~/.local/share>/SchrodingerBuild/{drafts,ignored,outbox}/<project>/<clone>', () => {
  const local = 'C:\\Users\\u\\AppData\\Local';
  // path.isAbsolute is platform-specific, so a Windows LOCALAPPDATA is only absolute on win32.
  const root = process.platform === 'win32' ? local : join('C:\\Users\\u', '.local', 'share');
  expect(hostDataDirs({ projectId: PROJECT, cloneId: CLONE, localAppData: local, home: 'C:\\Users\\u' })).toEqual({
    drafts: join(root, 'SchrodingerBuild', 'drafts', PROJECT, CLONE),
    ignored: join(root, 'SchrodingerBuild', 'ignored', PROJECT, CLONE),
    outbox: join(root, 'SchrodingerBuild', 'outbox', PROJECT, CLONE),
  });
  for (const localAppData of [undefined, '', 'AppData\\Local']) {
    expect(hostDataDirs({ projectId: PROJECT, cloneId: CLONE, localAppData, home: '/home/u' })).toEqual({
      drafts: join('/home/u', '.local', 'share', 'SchrodingerBuild', 'drafts', PROJECT, CLONE),
      ignored: join('/home/u', '.local', 'share', 'SchrodingerBuild', 'ignored', PROJECT, CLONE),
      outbox: join('/home/u', '.local', 'share', 'SchrodingerBuild', 'outbox', PROJECT, CLONE),
    });
  }
  expect(() => hostDataDirs({ projectId: '..', cloneId: CLONE, localAppData: local, home: '/h' })).toThrow(TypeError);
  expect(() => hostDataDirs({ projectId: PROJECT, cloneId: '../x', localAppData: local, home: '/h' })).toThrow(TypeError);
});

test('chooseDevImage: schrodinger.yml, then git config, then ask', () => {
  const ref = 'registry.example.com/team/dev:1';
  expect(chooseDevImage({ kind: 'builtin', lang: 'python' }, 'go')).toEqual({ kind: 'builtin', lang: 'python', source: 'yml' });
  expect(chooseDevImage({ kind: 'image', ref }, 'go')).toEqual({ kind: 'image', ref });
  expect(chooseDevImage({ kind: 'image', ref }, undefined)).toEqual({ kind: 'image', ref });
  expect(chooseDevImage(undefined, 'go')).toEqual({ kind: 'builtin', lang: 'go', source: 'git' });
  expect(chooseDevImage(undefined, undefined)).toEqual({ kind: 'ask' });
});

const ID = `sha256:${'0123456789abcdef'.repeat(4)}`;

function inspected(over: { Id?: unknown; Labels?: unknown; Volumes?: unknown; Env?: unknown; OnBuild?: unknown } = {}): string {
  return JSON.stringify({
    Id: 'Id' in over ? over.Id : ID,
    Config: {
      Labels: 'Labels' in over ? over.Labels : { 'io.sbuild.dev-image': '1', 'io.sbuild.lang': 'go', other: 'x' },
      Volumes: 'Volumes' in over ? over.Volumes : null,
      Env: 'Env' in over ? over.Env : ['PATH=/usr/bin', 'HOME=/root'],
      ...('OnBuild' in over ? { OnBuild: over.OnBuild } : {}),
    },
  });
}

/** What a custom image's editor container can write: no dev caches, no target. */
const WRITABLE = editorWritablePaths({ devCaches: [], targetTmpfs: [] });

test('parseImageFacts and customImageVerdict accept a labelled image without volumes or SBUILD_ env', () => {
  expect(parseImageFacts(inspected())).toEqual({ id: ID, dev: true, lang: 'go', volumes: 0, sbuildEnv: 0, onBuild: 0, loader: {} });
  expect(customImageVerdict(parseImageFacts(inspected()), WRITABLE)).toBe('ok');
  const python = parseImageFacts(inspected({ Labels: { 'io.sbuild.dev-image': '1', 'io.sbuild.lang': 'python' } }));
  expect(customImageVerdict(python, WRITABLE)).toBe('ok');
  // Docker leaves Volumes and Env out when the image declares none.
  expect(customImageVerdict(parseImageFacts(JSON.stringify({ Id: ID, Config: { Labels: { 'io.sbuild.dev-image': '1', 'io.sbuild.lang': 'go' } } })), WRITABLE)).toBe('ok');
});

test('customImageVerdict rejects missing labels, volumes, SBUILD_ env, a non-sha256 ID and broken JSON', () => {
  const rejected = (json: string) => expect(customImageVerdict(parseImageFacts(json), WRITABLE)).toBe('rejected');
  rejected(inspected({ Labels: null }));
  rejected(inspected({ Labels: { 'io.sbuild.dev-image': '0', 'io.sbuild.lang': 'go' } }));
  rejected(inspected({ Labels: { 'io.sbuild.dev-image': '1', 'io.sbuild.lang': 'cobol' } }));
  rejected(inspected({ Labels: { 'io.sbuild.dev-image': '1' } }));
  rejected(inspected({ Volumes: { '/data': {} } }));
  rejected(inspected({ Env: ['PATH=/usr/bin', 'SBUILD_ALIVE_TIMEOUT_SEC=999'] }));
  rejected(inspected({ Id: 'sha256:abc' }));
  rejected(inspected({ Id: `sha256:${'A'.repeat(64)}` }));
  rejected(inspected({ Id: 42 }));
  rejected(inspected({ Env: 'PATH=/usr/bin' }));
  rejected(inspected({ Volumes: ['/data'] }));
  rejected('{not json');
  rejected('null');
  rejected(JSON.stringify({ Id: ID }));
  expect(customImageVerdict(undefined, WRITABLE)).toBe('rejected');
  expect(parseImageFacts(inspected({ Env: ['SBUILD_X=1', 'SBUILD_Y=2', 'XSBUILD_=3'] }))?.sbuildEnv).toBe(2);
  expect(parseImageFacts(inspected({ Volumes: { '/a': {}, '/b': {} } }))?.volumes).toBe(2);
});

test('ignoredMaxBytesSetting keeps integers in 0..100 MiB and falls back to the default otherwise', () => {
  expect(ignoredMaxBytesSetting(0)).toBe(0);
  expect(ignoredMaxBytesSetting(5)).toBe(5);
  expect(ignoredMaxBytesSetting(100 * 1024 * 1024)).toBe(100 * 1024 * 1024);
  for (const bad of [undefined, null, -1, 1.5, 100 * 1024 * 1024 + 1, '1024', Number.NaN, Number.POSITIVE_INFINITY]) {
    expect(ignoredMaxBytesSetting(bad)).toBe(1_048_576);
  }
});

test('the sbuild.ignoredMaxBytes setting declares the protocol default and bounds', () => {
  const setting = manifest.contributes.configuration.properties['sbuild.ignoredMaxBytes'];
  expect(setting).toMatchObject({
    type: 'integer',
    default: DEFAULT_IGNORED_MAX_BYTES,
    minimum: 0,
    maximum: MAX_IGNORED_MAX_BYTES,
    scope: 'machine',
  });
});

test('containerName is stable per clone', () => {
  expect(containerName(CLONE)).toBe('sbuild-0123456789ab');
  expect(containerName(CLONE)).toBe(containerName(CLONE));
  expect(containerName('fedcba98-7654-4321-8fed-cba987654321')).not.toBe(containerName(CLONE));
  expect(containerName(CLONE)).toMatch(/^sbuild-[0-9a-f]{12}$/);
});

test('editorKind and serverDir', () => {
  expect(editorKind('cursor')).toBe('cursor');
  expect(editorKind('vscode')).toBe('code');
  expect(editorKind('vscode-insiders')).toBe('code');
  expect(serverDir('cursor')).toBe('/root/.cursor-server');
  expect(serverDir('code')).toBe('/root/.vscode-server');
  expect(imageTag('go', '0.1.0')).toBe('sbuild-dev-go:0.1.0');
  expect(imageTag('python', '0.1.0')).toBe('sbuild-dev-python:0.1.0');
  expect(imageTag('rust', '0.2.0')).toBe('sbuild-dev-rust:0.2.0');
});

test('containersExtensionId maps each editor to its attached-container extension', () => {
  expect(containersExtensionId(editorKind('cursor'))).toBe('anysphere.remote-containers');
  expect(containersExtensionId(editorKind('vscode'))).toBe('ms-vscode-remote.remote-containers');
  expect(containersExtensionId(editorKind('vscode-insiders'))).toBe('ms-vscode-remote.remote-containers');
});

test('containerCheckVerdict ends only on a definite "not running"', () => {
  expect(containerCheckVerdict(true)).toBe('alive');
  expect(containerCheckVerdict(false)).toBe('gone');
  expect(containerCheckVerdict(undefined)).toBe('unknown');
});

test('reloadCanceled is the cancellation the reload itself causes, nothing else', () => {
  // Cursor 3.31.15 (follow-up e2e, 2026-12-06): the pending reload command rejected with `Canceled` while the reload
  // tore this extension host down, and the setup took it for a failure and removed the container.
  const canceled = new Error('Canceled');
  canceled.name = 'Canceled';
  expect(reloadCanceled(canceled)).toBe(true);
  // A reload that failed for another reason still ends the session.
  expect(reloadCanceled(new Error('Canceled'))).toBe(false);
  expect(reloadCanceled(Object.assign(new Error('timeout'), { name: 'TimeoutError' }))).toBe(false);
  expect(reloadCanceled('Canceled')).toBe(false);
  expect(reloadCanceled({ message: 'Canceled' })).toBe(false);
  expect(reloadCanceled(undefined)).toBe(false);
  expect(reloadCanceled(null)).toBe(false);
});

test('machineSettings has the three autosave values from design 7', () => {
  const s = machineSettings();
  expect(s['files.autoSave']).toBe('afterDelay');
  expect(s['files.autoSaveDelay']).toBe(1000);
  expect(s['workbench.localHistory.enabled']).toBe(false);
  expect(s).toEqual({
    'files.autoSave': 'afterDelay',
    'files.autoSaveDelay': 1000,
    'workbench.localHistory.enabled': false,
    'go.toolsManagement.checkForUpdates': 'off',
    'go.toolsManagement.autoUpdate': false,
    'basedpyright.importStrategy': 'useBundled',
    'python.languageServer': 'None',
    'python.useEnvironmentsExtension': false,
    'cursorpyright.disableLanguageServices': true,
    'rust-analyzer.debug.engine': 'llvm-vs-code-extensions.lldb-dap',
    'clangd.path': '/usr/bin/clangd',
    'clangd.checkUpdates': false,
    'lldb-dap.executable-path': '/usr/local/bin/lldb-dap',
    'lldb-dap.initCommands': ['settings set target.disable-aslr false'],
    'lldb-dap.disableASLR': false,
    'java.server.launchMode': 'Standard',
    'java.configuration.updateBuildConfiguration': 'automatic',
    'java.debug.settings.onBuildFailureProceed': true,
    'redhat.telemetry.enabled': false,
    'dotnet.server.useOmnisharp': false,
    'dev.containers.copyGitConfig': false,
    'dev.containers.enableSSHAgentForwarding': false,
    'dev.containers.enableGPGAgentForwarding': false,
    'terminal.integrated.enablePersistentSessions': false,
    'terminal.integrated.persistentSessionReviveProcess': 'never',
    'terminal.integrated.shellIntegration.history': 0,
  });
});

test('extensionInListing finds <id>-<version> folders only', () => {
  const listing = ['extensions.json', 'sbuild.sbuild-workspace-0.1.0', 'golang.go-0.58.0', '.obsolete', ''].join('\n');
  expect(extensionInListing(listing, 'golang.go')).toBe(true);
  expect(extensionInListing(listing, 'detachhead.basedpyright')).toBe(false);
  expect(extensionInListing('detachhead.basedpyright-1.40.2-linux-x64\n', 'detachhead.basedpyright')).toBe(true);
  expect(extensionInListing('Golang.Go-0.58.0\r\n', 'golang.go')).toBe(true);
  // Another extension whose name merely starts with the ID.
  expect(extensionInListing('golang.go-nightly-2026.1.1\n', 'golang.go')).toBe(false);
});

test('extensionInListing skips folders the server marked obsolete', () => {
  const script = listExtensionsScript('cursor');
  expect(script).toContain('ls /root/.cursor-server/extensions;');
  expect(script).toContain('cat /root/.cursor-server/extensions/.obsolete');
  const separator = /echo (\S+);/.exec(script)![1]!;
  const out = (obsolete: string) => `golang.go-0.58.0-universal\n${separator}\n${obsolete}`;
  expect(extensionInListing(out(''), 'golang.go')).toBe(true);
  expect(extensionInListing(out('{"golang.go-0.58.0-universal":true}'), 'golang.go')).toBe(false);
  expect(extensionInListing(out('{"other.ext-1.0.0":true}'), 'golang.go')).toBe(true);
  expect(extensionInListing(out('not json'), 'golang.go')).toBe(true);
});

// M3-B Task 2: the rust dev image.
test('parseLabels accepts lang rust', () => {
  expect(parseLabels({ Labels: { 'io.sbuild.dev-image': '1', 'io.sbuild.lang': 'rust' } })).toEqual({ dev: true, lang: 'rust' });
  const rust = parseImageFacts(inspected({ Labels: { 'io.sbuild.dev-image': '1', 'io.sbuild.lang': 'rust' } }));
  expect(customImageVerdict(rust, WRITABLE)).toBe('ok');
});


// M3-B Task 3: .git read-only, /workspace size, dev caches, terminal settings (design 5.6, 5.7, 5.11).
const base = () => ({ name: 'n', image: 'sbuild-dev-rust:0.2.0', projectId: PROJECT, cloneId: CLONE, repoPath: '/home/u/r', ...DATA, kind: 'cursor' as const });
const mounts = (args: string[]) => args.flatMap((a, i) => (a === '--mount' ? [args[i + 1]!] : []));
const tmpfs = (args: string[]) => args.flatMap((a, i) => (a === '--tmpfs' ? [args[i + 1]!] : []));

test('runArgs mounts .git read-only after /repo', () => {
  const m = mounts(runArgs(base()));
  const repoAt = m.indexOf('type=bind,source=/home/u/r,target=/repo,readonly');
  expect(repoAt).toBeGreaterThanOrEqual(0);
  expect(m[repoAt + 1]).toBe(`type=bind,source=${join('/home/u/r', '.git')},target=/repo/.git,readonly`);
});

test('runArgs mounts /repo read-only and keeps .git and its aliases read-only', () => {
  const m = mounts(runArgs({ ...base(), dotGitAliases: ['.GIT', 'GIT~1'] }));
  const onRepo = m.filter((x) => /,target=\/repo(\/|,|$)/.test(x));
  expect(onRepo).toEqual([
    'type=bind,source=/home/u/r,target=/repo,readonly',
    `type=bind,source=${join('/home/u/r', '.git')},target=/repo/.git,readonly`,
    `type=bind,source=${join('/home/u/r', '.git')},target=/repo/.GIT,readonly`,
    `type=bind,source=${join('/home/u/r', '.git')},target=/repo/GIT~1,readonly`,
  ]);
  // The outbox is the container's only way to hand writes to the host: it stays writable.
  expect(m).toContain(`type=bind,source=${OUTBOX},target=/outbox`);
});

test('dotGitKind accepts a folder or a regular file and rejects anything else', () => {
  const st = (dir: boolean, file: boolean) => ({ isDirectory: () => dir, isFile: () => file });
  expect(dotGitKind(st(true, false))).toBe('dir');
  expect(dotGitKind(st(false, true))).toBe('file');
  expect(() => dotGitKind(st(false, false))).toThrow(UnsupportedDotGitError);
  try {
    dotGitKind(st(false, false));
  } catch (err) {
    expect((err as UnsupportedDotGitError).code).toBe('other');
  }
  try {
    dotGitKind(undefined);
    expect.unreachable();
  } catch (err) {
    expect(err).toBeInstanceOf(UnsupportedDotGitError);
    expect((err as UnsupportedDotGitError).code).toBe('missing');
  }
});

test('runArgs sizes /workspace from dev.memory', () => {
  const sized = tmpfs(runArgs({ ...base(), workspaceBytes: 4294967296 })).filter((t) => t.startsWith('/workspace:'));
  expect(sized).toEqual(['/workspace:exec,size=4294967296']);
  const plain = tmpfs(runArgs(base())).filter((t) => t.startsWith('/workspace:'));
  expect(plain).toEqual(['/workspace:exec,size=2g']);
});

test('runArgs mounts each dev cache volume at its fixed path', () => {
  const m = mounts(runArgs({ ...base(), caches: ['cargo-registry', 'go-modules'] }));
  const caches = m.filter((x) => x.includes('sbuild-devcache-'));
  expect(caches).toEqual([
    'type=volume,source=sbuild-devcache-0123abcd-cargo-registry,target=/root/.cargo/registry',
    'type=volume,source=sbuild-devcache-0123abcd-go-modules,target=/root/go/pkg/mod',
  ]);
  expect(mounts(runArgs(base())).some((x) => x.includes('sbuild-devcache-'))).toBe(false);
  expect(devCacheTarget('cargo-git')).toBe('/root/.cargo/git');
  expect(devCacheVolume(PROJECT, 'pip')).toBe('sbuild-devcache-0123abcd-pip');
});

// M5-B3: Maven's split local repository keeps downloads in cached/ and the project's own installs in installed/, so
// only cached/ goes on the disk volume (M5 language design 3.6).
test("the maven cache mounts on the split repository's cached folder", () => {
  const caches = mounts(runArgs({ ...base(), caches: ['maven'] })).filter((x) => x.includes('sbuild-devcache-'));
  expect(caches).toEqual(['type=volume,source=sbuild-devcache-0123abcd-maven,target=/root/.m2/repository/cached']);
});

// M5-B4: NuGet's HTTP cache holds only what was downloaded; the global packages folder (/root/.nuget/packages) also
// holds packages restored from a local folder source, which can be the project's own, so it stays on tmpfs (M5
// language design 3.6, M5-B4 plan image check 3).
test('the nuget cache mounts on the HTTP cache only', () => {
  const caches = mounts(runArgs({ ...base(), caches: ['nuget'] })).filter((x) => x.includes('sbuild-devcache-'));
  expect(caches).toEqual(['type=volume,source=sbuild-devcache-0123abcd-nuget,target=/root/.local/share/NuGet/http-cache']);
  expect(mounts(runArgs({ ...base(), caches: ['nuget'] })).some((x) => x.includes('target=/root/.nuget'))).toBe(false);
});

// M3-B final review: pip keeps wheels it builds from a versioned source archive (tox, `pip install dist/x-1.0.tar.gz`)
// in `wheels/` under its cache folder. Those are built from the project's own code, so only the HTTP cache (what was
// downloaded) goes on the disk volume; `wheels/` stays in the tmpfs /root.
test('the pip cache volume holds only pip HTTP cache, never its wheel cache', () => {
  expect(devCacheTarget('pip')).toBe('/root/.cache/pip/http-v2');
  for (const name of ['go-modules', 'pip', 'cargo-registry', 'cargo-git', 'maven', 'nuget'] as const) {
    const target = devCacheTarget(name);
    expect('/root/.cache/pip/wheels'.startsWith(`${target}/`) || target === '/root/.cache/pip/wheels').toBe(false);
  }
});

test('devCacheVolumeVerdict creates a missing volume, keeps ours and refuses a foreign one', () => {
  expect(devCacheVolumeVerdict(undefined, PROJECT)).toBe('create');
  expect(devCacheVolumeVerdict({ 'io.sbuild': '1', 'io.sbuild.project': PROJECT, 'io.sbuild.kind': 'devcache' }, PROJECT)).toBe('ok');
  expect(devCacheVolumeVerdict({ 'io.sbuild': '1', 'io.sbuild.project': CLONE, 'io.sbuild.kind': 'devcache' }, PROJECT)).toBe('foreign');
  expect(devCacheVolumeVerdict({ 'io.sbuild': '1', 'io.sbuild.project': PROJECT, 'io.sbuild.kind': 'cache' }, PROJECT)).toBe('foreign');
  expect(devCacheVolumeVerdict({}, PROJECT)).toBe('foreign');
});

test('machineSettings turns terminal persistence and history off', () => {
  const s = machineSettings();
  expect(s['terminal.integrated.enablePersistentSessions']).toBe(false);
  expect(s['terminal.integrated.persistentSessionReviveProcess']).toBe('never');
  expect(s['terminal.integrated.shellIntegration.history']).toBe(0);
});

// Grok review of PR #100: `docker volume create` returns 0 for a name that already exists and keeps that volume's labels.
test('devCacheVolumeAfterCreate trusts only the labels read back after creating', () => {
  const ours = { 'io.sbuild': '1', 'io.sbuild.project': PROJECT, 'io.sbuild.kind': 'devcache' };
  expect(devCacheVolumeAfterCreate(ours, PROJECT)).toBe('ok');
  expect(devCacheVolumeAfterCreate({}, PROJECT)).toBe('foreign');
  expect(devCacheVolumeAfterCreate({ ...ours, 'io.sbuild.project': 'other' }, PROJECT)).toBe('foreign');
  expect(devCacheVolumeAfterCreate(undefined, PROJECT)).toBe('failed');
});

// M3-B Task 4: the container proxy (design 5.8).
test('containerProxySetting accepts only scheme, host and port', () => {
  for (const v of [undefined, '', '  ']) expect(containerProxySetting(v), String(v)).toEqual({ kind: 'none' });
  const ok: Array<[string, string]> = [
    ['http://http.docker.internal:3128', 'http://http.docker.internal:3128'],
    ['http://proxy:3128/', 'http://proxy:3128'],
    ['https://proxy', 'https://proxy'],
    ['http://[::1]:3128', 'http://[::1]:3128'],
  ];
  for (const [v, url] of ok) expect(containerProxySetting(v), v).toEqual({ kind: 'ok', url });
  for (const v of [
    'http://user@proxy:3128',
    'http://user:pass@proxy:3128',
    'http://proxy:3128/path',
    'http://proxy:3128/?a=1',
    'http://proxy:3128/#x',
    'http://proxy:3128/?',
    'http://proxy:3128 ',
    'socks5://proxy:1080',
    'proxy:3128',
    42,
  ]) {
    expect(containerProxySetting(v), String(v)).toEqual({ kind: 'invalid' });
  }
});

test('runArgs passes the proxy to the container only when set', () => {
  const url = 'http://http.docker.internal:3128';
  const args = runArgs({ ...base(), proxy: url });
  const env = args.flatMap((a, i) => (a === '-e' ? [args[i + 1]!] : []));
  expect(env).toEqual([
    'SBUILD_ALIVE_TIMEOUT_SEC=290',
    `HTTP_PROXY=${url}`,
    `HTTPS_PROXY=${url}`,
    `http_proxy=${url}`,
    `https_proxy=${url}`,
    'NO_PROXY=localhost,127.0.0.1',
    'no_proxy=localhost,127.0.0.1',
  ]);
  expect(proxyEnvArgs(url)).toEqual(args.slice(args.indexOf(`HTTP_PROXY=${url}`) - 1, args.indexOf('no_proxy=localhost,127.0.0.1') + 1));
  expect(runArgs(base()).some((a) => /proxy/i.test(a))).toBe(false);
});

test('devImageBuildArgs adds the four proxy build args', () => {
  const url = 'http://http.docker.internal:3128';
  const dockerfile = join('/r/images', 'dev-rust', 'Dockerfile');
  expect(devImageBuildArgs('sbuild-dev-rust:0.2.0', '/r/images', 'rust', url)).toEqual([
    'build',
    '--build-arg', `HTTP_PROXY=${url}`,
    '--build-arg', `HTTPS_PROXY=${url}`,
    '--build-arg', `http_proxy=${url}`,
    '--build-arg', `https_proxy=${url}`,
    '-t', 'sbuild-dev-rust:0.2.0', '-f', dockerfile, '/r/images',
  ]);
  expect(devImageBuildArgs('sbuild-dev-go:0.2.0', '/r/images', 'go')).toEqual(['build', '-t', 'sbuild-dev-go:0.2.0', '-f', join('/r/images', 'dev-go', 'Dockerfile'), '/r/images']);
});

// M3-B Task 5: liveness while the workspace extension install waits on a trust dialog.
test('the setup alive script only touches the alive file', () => {
  expect(SETUP_ALIVE_SCRIPT).toBe('touch /run/sbuild/alive');
});

test('machineSettings turns the pulled-along Python language servers off', () => {
  const s = machineSettings();
  expect(s['python.languageServer']).toBe('None');
  expect(s['cursorpyright.disableLanguageServices']).toBe(true);
});

// Joined measurement 2026-12-28 (VS Code 1.151.1): ms-python.python's pack brings ms-python.vscode-python-envs, a smaller
// download that arrives and activates first. It then finds no ms-python.python, gives up for the rest of the window, and
// the first session has no interpreter: no tests, and a debug start that never answers.
test('machineSettings keeps ms-python.python finding the interpreter itself', () => {
  // An explicit false: the editor turns the unset default on for some users (an experiment).
  expect(machineSettings()['python.useEnvironmentsExtension']).toBe(false);
});

// M5-B2: the image's clangd and lldb-dap, and ASLR left on for the default seccomp profile (M5 language design 5).
test('machineSettings carries the C/C++ keys', () => {
  const s = machineSettings();
  expect(s['clangd.path']).toBe('/usr/bin/clangd');
  expect(s['clangd.checkUpdates']).toBe(false);
  // M8 spike S2: the path both images have (a link in C/C++, the Rust value display entry script in Rust).
  expect(s['lldb-dap.executable-path']).toBe('/usr/local/bin/lldb-dap');
  expect(s['lldb-dap.initCommands']).toEqual(['settings set target.disable-aslr false']);
  expect(s['lldb-dap.disableASLR']).toBe(false);
});

// M5-B3: the Java extensions' four keys (M5 language design 3.5).
test('machineSettings carries the Java keys', () => {
  const s = machineSettings();
  expect(s['java.server.launchMode']).toBe('Standard');
  expect(s['java.configuration.updateBuildConfiguration']).toBe('automatic');
  expect(s['java.debug.settings.onBuildFailureProceed']).toBe(true);
  expect(s['redhat.telemetry.enabled']).toBe(false);
});

// M5-B4: the C# fork's language server is Roslyn LS from its VSIX, not OmniSharp (M5 language design 3.5, 7).
test('machineSettings turns OmniSharp off for C#', () => {
  expect(machineSettings()['dotnet.server.useOmnisharp']).toBe(false);
});

// M3-B Task 6: the editor's git config copy (design 5.9).
test('machineSettings stops the container extension copying git config or forwarding the SSH agent', () => {
  const s = machineSettings();
  expect(s['dev.containers.copyGitConfig']).toBe(false);
  expect(s['dev.containers.enableSSHAgentForwarding']).toBe(false);
});

// Grok review of PR #103: a host whose git config is ~/.config/git/config gets it copied to the XDG path.
// M3-B final review: Cursor copied the git config and forwarded the SSH agent although the Machine settings said no
// (first session of a profile); VS Code forwarded the GPG agent and left a credential helper and REMOTE_CONTAINERS_IPC.
test('the host forwarding cleanup removes the copied files and the forwarded agent and helper sockets', () => {
  for (const path of [
    '/root/.gitconfig',
    '/root/.config/git/config',
    '/root/.ssh/known_hosts',
    '/root/.docker/config.json',
    '/root/.gnupg/S.gpg-agent',
    '/tmp/cursor-remote-ssh-',
    '/tmp/vscode-ssh-auth-',
    '/tmp/vscode-remote-containers-',
  ]) {
    expect(HOST_FORWARD_CLEANUP_SCRIPT).toContain(path);
  }
  // Wherever an extension put them: the sockets the container's processes are told to use.
  for (const name of ['SSH_AUTH_SOCK', 'REMOTE_CONTAINERS_IPC']) expect(HOST_FORWARD_CLEANUP_SCRIPT).toContain(name);
  // Grok review of PR #109: a socket path with a space must stay one word (read line by line, no temp file in /tmp).
  expect(HOST_FORWARD_CLEANUP_SCRIPT).toContain('IFS= read -r v');
  expect(HOST_FORWARD_CLEANUP_SCRIPT).toContain('rm -f -- "$v"');
  expect(HOST_FORWARD_CLEANUP_SCRIPT).not.toContain('for v in $(socks)');
  // It prints only counts: what it removed and what is still there afterwards (fail closed on the second).
  // The third says whether a credential folder was there when it started, removed or not.
  expect(HOST_FORWARD_CLEANUP_SCRIPT.trimEnd().endsWith('echo "$n $left $fwd"')).toBe(true);
});

// Where no process can be started (--pids-limit), the shell gives an empty list and goes on. That is no clean result:
// images/test-images.mjs item 16 runs the script there.
test('the host forwarding cleanup answers only when it read the sockets of every process, twice', () => {
  const lines = HOST_FORWARD_CLEANUP_SCRIPT.split('\n');
  const socks = lines.find((l) => l.startsWith('socks() {'));
  expect(socks).toMatch(/done; echo end; \}$/);
  // The names stay on the lines, so no value of an environment entry reads as the last line.
  expect(socks).not.toContain('cut');
  const reads = lines.filter((l) => l.startsWith('while IFS= read -r v; do'));
  expect(reads).toHaveLength(2);
  for (const line of reads) expect(line).toContain('do if [ "$v" = end ]; then lists=$((lists+1)); continue; fi; v=${v#*=}; ');
  expect(lines.at(-2)).toBe('[ "$lists" = 2 ] || exit 1');
});

// Agent host forwarding plan, Task 2: VS Code 1.149.0+ opens git.sock and ssh-agent.sock in /tmp/vscode-ah-fwd-* and
// the GPG agent in GnuPG's socket folder. The cleanup removes the same two globs as sbuild-watch and counts what stays.
test('the host forwarding cleanup removes and counts the agent host paths', () => {
  const lines = HOST_FORWARD_CLEANUP_SCRIPT.split('\n');
  const gnupg = lines.findIndex((l) => l.startsWith('for p in /root/.gnupg/S.*;'));
  const fwd = lines.findIndex((l) => l.startsWith('for p in /tmp/vscode-ah-fwd-*;'));
  const rest = lines.findIndex((l) => l.startsWith('for p in /tmp/vscode-ah-*;'));
  const countLeft = lines.findIndex((l) => l.startsWith('for p in /tmp/vscode-ah-* /root/.gnupg/S.*;'));
  expect(gnupg).toBeGreaterThan(-1);
  // GnuPG's sockets, then the credential folders, then any other agent host path (a large folder cannot delay them).
  expect(fwd).toBeGreaterThan(gnupg);
  expect(rest).toBeGreaterThan(fwd);
  for (const at of [gnupg, fwd, rest]) expect(lines[at]).toContain('if [ -e "$p" ] || [ -L "$p" ]; then');
  // Only the credential folders are the channel, and they are noted before their removal (agent host block design 4).
  expect(lines[fwd]).toContain('then fwd=1; rm -rf');
  expect(lines.filter((l) => l.includes('fwd=1'))).toHaveLength(1);
  expect(lines.indexOf('fwd=0')).toBeGreaterThan(-1);
  expect(lines.indexOf('fwd=0')).toBeLessThan(fwd);
  // GnuPG's sockets without -r: a linked /root/.gnupg must not lose a folder in its target (Grok review of PR #151).
  expect(lines[gnupg]).toContain('rm -f -- "$p" 2>/dev/null && n=$((n+1))');
  // rm -r for the folders; its errors would name the path.
  for (const at of [fwd, rest]) expect(lines[at]).toContain('rm -rf -- "$p" 2>/dev/null && n=$((n+1))');
  // What is still there afterwards is counted with the same globs, one entry per name (no multi-path ls).
  expect(countLeft).toBeGreaterThan(rest);
  expect(lines[countLeft]).toContain('if [ -e "$p" ] || [ -L "$p" ]; then left=$((left+1)); fi');
  expect(HOST_FORWARD_CLEANUP_SCRIPT).not.toMatch(/\bls\b/);
});

test('hostForwardCleanupCount reads the removed and left counts and the channel the cleanup prints', () => {
  expect(hostForwardCleanupCount('0 0 0\n')).toEqual({ removed: 0, left: 0, channel: false });
  expect(hostForwardCleanupCount('3 1 1\n')).toEqual({ removed: 3, left: 1, channel: true });
  expect(hostForwardCleanupCount('')).toBeUndefined();
  expect(hostForwardCleanupCount('3 0\n')).toBeUndefined();
  expect(hostForwardCleanupCount('3 0 2\n')).toBeUndefined();
  expect(hostForwardCleanupCount('x 0 0\n')).toBeUndefined();
  expect(hostForwardCleanupCount('1 0 0\n2 0 0\n')).toBeUndefined();
});

// Agent host block design 4: what the watch says about VS Code's credential channels, read with `docker logs -t`.
const at = (sec: number) => `2026-12-27T01:02:${String(sec).padStart(2, '0')}.123456789Z`;
const logs = (stderr: string, more: { code?: number; stdout?: string } = {}) => ({ code: 0, stdout: '', ...more, stderr });

test('watchStatus reads the watch\'s status lines', () => {
  const not = (sec: number) => `${at(sec)} ${WATCH_NOT_SEEN_LINE}\n`;
  const seen = (sec: number) => `${at(sec)} ${WATCH_SEEN_LINE}\n`;
  expect(watchStatus(logs(not(1) + not(6)))).toEqual({ state: 'notSeen', last: at(6) });
  // Seen once is enough, wherever it stands: a reloaded window reads the whole log again.
  expect(watchStatus(logs(not(1) + seen(6) + seen(11)))).toEqual({ state: 'seen', last: at(11) });
  expect(watchStatus(logs(seen(1) + not(6)))).toEqual({ state: 'seen', last: at(6) });
  expect(watchStatus(logs(not(1) + `${at(2)} sbuild-watch: removed 1 forwarding path(s)\n`))).toEqual({ state: 'notSeen', last: at(1) });
});

test('watchStatus does not take silence, a failed read or other output for an answer', () => {
  const not = `${at(1)} ${WATCH_NOT_SEEN_LINE}\n`;
  expect(watchStatus(logs(''))).toEqual({ state: 'none' });
  expect(watchStatus(logs(`${at(1)} sbuild-watch: removed 2 forwarding path(s)\n`))).toEqual({ state: 'none' });
  // docker() gives -1 and a cut output past its 64 MiB, whatever it holds.
  expect(watchStatus(logs(not, { code: -1 }))).toEqual({ state: 'failed' });
  expect(watchStatus(logs(not, { code: 1 }))).toEqual({ state: 'failed' });
  // A channel in the part that was read is an answer all the same.
  expect(watchStatus(logs(`${not}${at(2)} ${WATCH_SEEN_LINE}\n`, { code: -1 })).state).toBe('seen');
  // The watch writes to stderr only.
  expect(watchStatus(logs('', { stdout: not }))).toEqual({ state: 'none' });
  for (const line of [`${at(1)} x ${WATCH_NOT_SEEN_LINE}`, `${at(1)} ${WATCH_NOT_SEEN_LINE} x`, `${at(1)}  ${WATCH_NOT_SEEN_LINE}`, WATCH_NOT_SEEN_LINE, `x ${WATCH_NOT_SEEN_LINE}`]) {
    expect(watchStatus(logs(`${line}\n`)), line).toEqual({ state: 'none' });
  }
});

test('watchStatus counts only lines after the last one read', () => {
  const not = (sec: number) => `${at(sec)} ${WATCH_NOT_SEEN_LINE}\n`;
  // `docker logs --since` gives the line of that very time again: a stopped watch must not look alive.
  expect(watchStatus(logs(not(6)), at(6))).toEqual({ state: 'none' });
  expect(watchStatus(logs(not(1) + not(6)), at(6))).toEqual({ state: 'none' });
  expect(watchStatus(logs(not(6) + not(11)), at(6))).toEqual({ state: 'notSeen', last: at(11) });
  expect(watchStatus(logs(not(6) + `${at(11)} ${WATCH_SEEN_LINE}\n`), at(6))).toEqual({ state: 'seen', last: at(11) });
});

test('the watch writes the lines the editor reads', () => {
  const watch = readFileSync(join(__dirname, '..', '..', '..', 'images', 'common', 'sbuild-watch'), 'utf8').replaceAll('\r\n', '\n');
  const prefix = /^\s*echo "(sbuild-watch: agent host channel )\$channel" >&2$/m.exec(watch)?.[1];
  expect(prefix).toBeDefined();
  const values = [...watch.matchAll(/\bchannel=(?:'([^']*)'|(\w+))/g)].map((m) => m[1] ?? m[2]);
  expect(values).toEqual(['not seen', 'seen']);
  expect(values.map((v) => `${prefix}${v}`)).toEqual([WATCH_NOT_SEEN_LINE, WATCH_SEEN_LINE]);
});

test('hostForwardResult: a channel that was there is never clean, and no answer is a failure', () => {
  const counts = (removed: number, left: number, channel = false) => ({ removed, left, channel });
  expect(hostForwardResult(counts(0, 0), 'notSeen')).toBe('clean');
  // Copied settings and forwarded agents that are gone again: as before.
  expect(hostForwardResult(counts(3, 0), 'notSeen')).toBe('clean');
  expect(hostForwardResult(counts(3, 1), 'notSeen')).toBe('left');
  // Removed, but it was there: a connection made before stays open.
  expect(hostForwardResult(counts(1, 0, true), 'notSeen')).toBe('left');
  expect(hostForwardResult(counts(0, 0), 'seen')).toBe('left');
  expect(hostForwardResult(counts(0, 0), 'none')).toBe('failed');
  expect(hostForwardResult(counts(0, 0), 'failed')).toBe('failed');
  expect(hostForwardResult(undefined, 'notSeen')).toBe('failed');
  // What is known to be there wins over what could not be asked.
  expect(hostForwardResult(undefined, 'seen')).toBe('left');
  expect(hostForwardResult(counts(0, 1), 'none')).toBe('left');
  expect(hostForwardResult(counts(1, 0, true), 'failed')).toBe('left');
  // Cursor has no agent host: its log is not read, and the cleanup counts as before.
  expect(hostForwardResult(counts(0, 0), undefined)).toBe('clean');
  expect(hostForwardResult(counts(0, 1), undefined)).toBe('left');
  expect(hostForwardResult(undefined, undefined)).toBe('failed');
});

// Cursor Security Agent on PR #109: container code could keep the periodic cleanup failing (kill it, time it out)
// while a late forwarding stays usable. A few failures in a row end the session; one transient failure does not.
test('hostForwardCheck ends the session on anything left, or on repeated failures', () => {
  expect(hostForwardCheck(0, 'clean')).toEqual({ failures: 0, end: false });
  expect(hostForwardCheck(2, 'clean')).toEqual({ failures: 0, end: false });
  expect(hostForwardCheck(0, 'left')).toEqual({ failures: 0, end: true });
  expect(hostForwardCheck(0, 'failed')).toEqual({ failures: 1, end: false });
  expect(hostForwardCheck(HOST_FORWARD_MAX_FAILURES - 1, 'failed')).toEqual({ failures: HOST_FORWARD_MAX_FAILURES, end: true });
  expect(HOST_FORWARD_MAX_FAILURES).toBe(3);
});

test('machineSettings also turns the GPG agent forwarding off', () => {
  expect(machineSettings()['dev.containers.enableGPGAgentForwarding']).toBe(false);
});

// M3-B Task 7: forwarded ports must stay on loopback (design 5.10).
test('localPortHostVerdict allows only the localhost default', () => {
  expect(localPortHostVerdict(undefined)).toBe('ok');
  expect(localPortHostVerdict('localhost')).toBe('ok');
  for (const v of ['allInterfaces', '', 'LOCALHOST', 42, null]) expect(localPortHostVerdict(v), String(v)).toBe('exposed');
});

// M13 design 5.5 (ONBUILD) and 5.6 (the watch's own loader): the facts carry how many ONBUILD triggers an image declares
// and its loader variables, which are judged on the host and never leave it.
test('image facts read OnBuild and the loader variables', () => {
  expect(parseImageFacts(inspected({ OnBuild: ['RUN x'] }))?.onBuild).toBe(1);
  expect(parseImageFacts(inspected({ OnBuild: ['RUN x', 'COPY . /x'] }))?.onBuild).toBe(2);
  expect(parseImageFacts(inspected())?.onBuild).toBe(0);
  expect(parseImageFacts(inspected({ OnBuild: null }))?.onBuild).toBe(0);
  expect(parseImageFacts(inspected({ OnBuild: 'RUN x' }))).toBeUndefined();
  expect(parseImageFacts(inspected({ OnBuild: { 0: 'RUN x' } }))).toBeUndefined();
  const facts = parseImageFacts(
    inspected({
      Env: ['PATH=/usr/bin', 'LD_PRELOAD=/a.so', 'LD_PRELOAD=/x', 'LD_AUDIT=a', 'GCONV_PATH=/g', 'LD_LIBRARY_PATH=/usr/local/lib', 'LD_LIBRARY_PATHX=/root'],
    }),
  );
  expect(facts?.loader).toEqual({ preload: '/a.so', audit: 'a', gconv: '/g', libraryPath: '/usr/local/lib' });
  // Repeated names: every entry is judged (an empty later entry hides nothing).
  const repeated = (...env: string[]) => loaderEnvVerdict(parseImageFacts(inspected({ Env: env }))!.loader, WRITABLE);
  expect(repeated('LD_AUDIT=/root/a.so', 'LD_AUDIT=')).toBe('rejected');
  expect(repeated('GCONV_PATH=', 'GCONV_PATH=/root/g')).toBe('rejected');
  expect(repeated('LD_PRELOAD=/x.so', 'LD_PRELOAD=')).toBe('rejected');
  expect(repeated('LD_LIBRARY_PATH=/root/lib', 'LD_LIBRARY_PATH=/usr/lib')).toBe('rejected');
  expect(repeated('LD_LIBRARY_PATH=/usr/lib', 'LD_LIBRARY_PATH=/root/lib')).toBe('rejected');
  expect(repeated('LD_LIBRARY_PATH=/usr/lib', 'LD_LIBRARY_PATH=', 'LD_LIBRARY_PATH=/opt/x/lib')).toBe('ok');
  expect(repeated('LD_AUDIT=', 'LD_AUDIT=')).toBe('ok');
  // execve passes each entry up to its first NUL: the loader sees "/usr/local/lib:/workspace".
  expect(repeated('LD_LIBRARY_PATH=/usr/local/lib:/workspace\u0000x')).toBe('rejected');
  expect(repeated('LD_LIBRARY_PATH=/root\u0000/lib')).toBe('rejected');
  expect(parseImageFacts(inspected({ Env: ['LD_PRELOAD\u0000=/x.so'] }))?.loader).toEqual({});
  expect(parseImageFacts(inspected({ Env: ['LD_AUDIT=\u0000/root/a.so'] }))?.loader).toEqual({ audit: '' });
  // An entry without "=" is not a variable the loader can read.
  expect(parseImageFacts(inspected({ Env: ['LD_PRELOAD'] }))?.loader).toEqual({});
  expect(parseImageFacts(inspected({ Env: ['LD_PRELOAD='] }))?.loader).toEqual({ preload: '' });
});

test('editorWritablePaths lists every place the editor container can write', () => {
  expect(editorWritablePaths({ devCaches: ['pip'], targetTmpfs: ['/cache/deps'] })).toEqual([
    '/workspace',
    '/root',
    '/tmp',
    '/run/sbuild',
    '/drafts',
    '/ignored',
    '/outbox',
    '/import',
    devCacheTarget('pip'),
    '/cache/deps',
  ]);
});

// `planTargetTmpfs` and `editorWritablePaths` know the container's mounts from lists of their own. What `runArgs` mounts
// is read from its arguments, so a mount added there alone fails here.
test('the lists of the mounts and of the writable places cover everything runArgs mounts', () => {
  const caches = [...DEV_CACHE_NAMES];
  const targetTmpfs = ['/cache/deps', '/srv/out'];
  const atOrUnder = (path: string, base: string) => path === base || path.startsWith(`${base}/`);
  for (const kind of ['cursor', 'code'] as const) {
    const args = runArgs({ ...base(), kind, repoPath: HOST_REPO, importPath: HOST_IMPORT, dotGitAliases: ['.GIT', 'GIT~1'], caches, targetTmpfs });
    const mounted = [
      ...tmpfs(args).map((t) => ({ path: t.slice(0, t.indexOf(':')), writable: true })),
      ...mounts(args).map((m) => {
        const fields = m.split(',');
        return { path: fields.find((f) => f.startsWith('target='))!.slice('target='.length), writable: !fields.includes('readonly') };
      }),
    ];
    // Nothing mounts in the container by another flag.
    expect(args.filter((a) => /^(?:-v|--volume|--volumes-from|--device)(?:=|$)/.test(a))).toEqual([]);

    // No target path may be put at one of them (its own tmpfs are the plan itself).
    for (const { path } of mounted.filter((m) => !targetTmpfs.includes(m.path))) {
      expect(planTargetTmpfs({ caches: [path], writable: [], devCaches: caches }).kind, path).toBe('clash');
    }

    const writable = editorWritablePaths({ devCaches: caches, targetTmpfs });
    for (const { path } of mounted.filter((m) => m.writable)) expect(writable.some((w) => atOrUnder(path, w)), path).toBe(true);
    // And the list names no place that is not there.
    for (const path of writable) expect(mounted.map((m) => m.path)).toContain(path);
  }
});

test('loader verdict', () => {
  const writable = editorWritablePaths({ devCaches: ['pip'], targetTmpfs: ['/cache/deps'] });
  const verdict = (loader: Parameters<typeof loaderEnvVerdict>[0]) => loaderEnvVerdict(loader, writable);
  for (const loader of [{ preload: '/usr/lib/x.so' }, { audit: 'a' }, { gconv: '/usr/lib/gconv' }]) {
    expect(verdict(loader), JSON.stringify(loader)).toBe('rejected');
  }
  for (const libraryPath of [
    '/root/lib',
    '/usr/../root/lib',
    '/usr/lib/./../../workspace',
    '/workspace',
    '/cache/deps/lib',
    `${devCacheTarget('pip')}/x`,
    'lib',
    '/usr/local/lib::/usr/lib',
    ':/usr/lib',
    // glibc also splits on ";" (ld.so(8)), so this names /root/lib.
    '/usr/lib;/root/lib',
    '/usr/lib;',
    // The loader expands $ORIGIN, $LIB and $PLATFORM, which the textual fold cannot see.
    '/usr/$LIB',
    '/opt/${ORIGIN}/../x',
    // Kernel links, not image content: /proc/self/root/workspace is /workspace.
    '/proc/self/root/workspace/lib',
    '/proc',
    '/dev/shm',
    '/sys/x',
  ]) {
    expect(verdict({ libraryPath }), libraryPath).toBe('rejected');
  }
  expect(verdict({})).toBe('ok');
  expect(verdict({ preload: '', gconv: '', audit: '' })).toBe('ok');
  expect(verdict({ libraryPath: '' })).toBe('ok');
  for (const libraryPath of ['/usr/local/lib:/opt/x/lib', '/rootfs/lib', '/usr/lib/../local/lib', '/tmpx', '/run/sbuildx/lib', '/usr/lib;/opt/x/lib']) {
    expect(verdict({ libraryPath }), libraryPath).toBe('ok');
  }
});

test('a trailing colon in LD_LIBRARY_PATH is rejected', () => {
  expect(loaderEnvVerdict({ libraryPath: '/usr/local/lib:' }, WRITABLE)).toBe('rejected');
});

test('custom image verdict needs a clean loader', () => {
  expect(customImageVerdict(parseImageFacts(inspected({ Env: ['PATH=/usr/bin', 'LD_LIBRARY_PATH=/root/lib'] })), WRITABLE)).toBe('rejected');
  expect(customImageVerdict(parseImageFacts(inspected({ Env: ['LD_PRELOAD=/usr/lib/x.so'] })), WRITABLE)).toBe('rejected');
  expect(customImageVerdict(parseImageFacts(inspected({ Env: ['LD_LIBRARY_PATH=/usr/local/lib'] })), WRITABLE)).toBe('ok');
  // The caches the start mounts are writable too.
  const pip = editorWritablePaths({ devCaches: ['pip'], targetTmpfs: [] });
  const underPip = parseImageFacts(inspected({ Env: [`LD_LIBRARY_PATH=${devCacheTarget('pip')}`] }));
  expect(customImageVerdict(underPip, pip)).toBe('rejected');
  // A parent's ONBUILD already ran when the custom image was built; it is not judged here.
  expect(customImageVerdict(parseImageFacts(inspected({ OnBuild: ['RUN x'] })), WRITABLE)).toBe('ok');
});

// The watchdog runs for the container's whole life: its tools (date, stat, rm, sleep) must not come from an image's
// ENV PATH or loader variables (M13 design 5.6, A7). The value is the extension's FIXED_PATH.
test('sbuild-watch sets the fixed environment first', () => {
  const lines = readFileSync(join(__dirname, '..', '..', '..', 'images', 'common', 'sbuild-watch'), 'utf8').split(/\r?\n/);
  expect(lines[0]).toBe('#!/bin/sh');
  const commands = lines.filter((l) => l.trim() !== '' && !l.trimStart().startsWith('#'));
  const at = commands.indexOf('set -eu');
  expect(at).toBeGreaterThanOrEqual(0);
  expect(commands.slice(at + 1, at + 4)).toEqual([`PATH=${FIXED_PATH}`, 'export PATH', 'unset LD_PRELOAD LD_LIBRARY_PATH LD_AUDIT GCONV_PATH']);
});
