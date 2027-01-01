import { spawnSync } from 'node:child_process';
import { chmodSync, cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { envImageBuildArgs, envImageTag } from '@sbuild/targets';
import { expect, test } from 'vitest';
import { FIXED_EXEC_ENV, devCacheTarget, planTargetTmpfs, proxyBuildArgs } from '../src/container.js';
import { devTargetStopText } from '../src/dev-target-notices.js';
import {
  OVERLAY_RECIPE,
  PROBE_SCRIPT,
  PROBE_TOOLS,
  overlayBuildArgs,
  overlayPinTag,
  overlayRecipeHash,
  overlayTag,
  parseProbe,
  probeCodeText,
  probeKeyAt,
  probeName,
  probeRunArgs,
  probeStop,
  targetEnvBuildArgs,
  unsupportedText,
} from '../src/target-image.js';

const EDITOR = ['/workspace', '/repo', '/drafts', '/ignored', '/outbox', '/import', '/run/sbuild', '/root/.cursor-server', '/root/.vscode-server'];
const SYSTEM = ['/bin', '/sbin', '/lib', '/lib32', '/lib64', '/libx32', '/usr', '/etc', '/proc', '/sys', '/dev', '/run', '/boot'];

function plan(caches: string[], writable: string[] = [], devCaches: Parameters<typeof planTargetTmpfs>[0]['devCaches'] = []) {
  return planTargetTmpfs({ caches, writable, devCaches });
}

// M13 design 5.7: a target tmpfs at, under or above an editor mount or a system folder would hide it.
test('editor mounts and system folders clash, above or below', () => {
  for (const base of [...EDITOR, ...SYSTEM]) {
    expect(plan([base])).toEqual({ kind: 'clash', at: 'build.caches[0]' });
    expect(plan([`${base}/x`])).toEqual({ kind: 'clash', at: 'build.caches[0]' });
    expect(plan([], [base])).toEqual({ kind: 'clash', at: 'build.writable[0]' });
    expect(plan([], [`${base}/x/y`])).toEqual({ kind: 'clash', at: 'build.writable[0]' });
  }
  expect(plan(['/usr/local/cargo'])).toEqual({ kind: 'clash', at: 'build.caches[0]' });
  // Above an editor mount: /run is a system folder, /root/.vscode-server's parent /root is refused by isMountPath.
  expect(plan(['/cache/a', '/run'])).toEqual({ kind: 'clash', at: 'build.caches[1]' });
  // /root/.cache is beside /root/.vscode-server, not above it.
  expect(plan(['/root/.cache'])).toEqual({ kind: 'ok', tmpfs: [] });
  expect(plan(['/root/.vscode-server/x'])).toEqual({ kind: 'clash', at: 'build.caches[0]' });
  // Segment by segment: /usrx and /workspaces are neither /usr nor /workspace.
  expect(plan(['/usrx', '/workspaces/a'])).toEqual({ kind: 'ok', tmpfs: ['/usrx', '/workspaces/a'] });
  // The first clash in caches, then writable, names the place.
  expect(plan(['/cache/a'], ['/cache/b', '/etc/x'])).toEqual({ kind: 'clash', at: 'build.writable[1]' });
});

test('a dev.caches path clashes before the /root skip', () => {
  const mod = devCacheTarget('go-modules');
  expect(mod).toBe('/root/go/pkg/mod');
  expect(plan([mod], [], ['go-modules'])).toEqual({ kind: 'clash', at: 'build.caches[0]' });
  expect(plan(['/root/go'], [], ['go-modules'])).toEqual({ kind: 'clash', at: 'build.caches[0]' });
  expect(plan([`${mod}/x`], [], ['go-modules'])).toEqual({ kind: 'clash', at: 'build.caches[0]' });
  // Without that cache, the same paths are under /root and get no tmpfs of their own.
  expect(plan([mod, '/root/go'])).toEqual({ kind: 'ok', tmpfs: [] });
  // The parser refuses these (isMountPath), but the function still answers clash.
  for (const path of ['/', '/root', '/tmp', 'relative', '/cache/../usr', '/cache/./a', '', '/cache/a:ro']) {
    expect(plan([path])).toEqual({ kind: 'clash', at: 'build.caches[0]' });
  }
});

test('paths under /root or /tmp that do not clash are skipped', () => {
  expect(plan(['/root/.cache/x', '/tmp/build'])).toEqual({ kind: 'ok', tmpfs: [] });
  expect(plan(['/root/.cache/x', '/cache/a'], ['/tmp/build'])).toEqual({ kind: 'ok', tmpfs: ['/cache/a'] });
});

test('a path in both caches and writable mounts once', () => {
  expect(plan(['/cache/a'], ['/cache/a'])).toEqual({ kind: 'ok', tmpfs: ['/cache/a'] });
});

test('order is kept', () => {
  expect(plan(['/cache/b', '/cache/a'], ['/srv/out'])).toEqual({ kind: 'ok', tmpfs: ['/cache/b', '/cache/a', '/srv/out'] });
});

// ---- Task 8: env image, overlay, probe (M13 design 5.4–5.6) ------------------------------------------------------

const PROJECT = '5b0d1d6e-4567-49ab-8def-0123456789ab';
const CLONE = '01234567-89ab-4cde-8f01-23456789abcd';
const ENV_ID = `sha256:${'a'.repeat(64)}`;
const IMAGES_DIR = join(__dirname, '..', '..', '..', 'images');
const SECCOMP = 'C:\\ext\\resources\\seccomp.json';

test('env build args add the proxy before the dash', () => {
  const tag = envImageTag(PROJECT, 'FROM debian\n');
  expect(targetEnvBuildArgs(tag, PROJECT)).toEqual(envImageBuildArgs(tag, PROJECT));
  const proxied = targetEnvBuildArgs(tag, PROJECT, 'http://proxy.local:3128');
  const plain = envImageBuildArgs(tag, PROJECT);
  expect(proxied).toEqual([...plain.slice(0, -1), ...proxyBuildArgs('http://proxy.local:3128'), '-']);
  expect(proxyBuildArgs('http://proxy.local:3128')).toEqual([
    '--build-arg', 'HTTP_PROXY=http://proxy.local:3128',
    '--build-arg', 'HTTPS_PROXY=http://proxy.local:3128',
    '--build-arg', 'http_proxy=http://proxy.local:3128',
    '--build-arg', 'https_proxy=http://proxy.local:3128',
  ]);
  expect(() => targetEnvBuildArgs(tag, PROJECT, 'http://user:pw@proxy.local')).toThrow(TypeError);
});

test('overlay pin tag is a fresh name', () => {
  const a = overlayPinTag(PROJECT);
  expect(a).toMatch(/^sbuild-envpin-5b0d1d6e:[0-9a-f]{16}$/);
  expect(overlayPinTag(PROJECT)).not.toBe(a);
  for (const bad of ['', 'x', PROJECT.toUpperCase(), `${PROJECT}0`]) expect(() => overlayPinTag(bad)).toThrow(TypeError);
});

test('the overlay Dockerfile declares BASE_IMAGE before its first FROM', () => {
  const lines = readFileSync(join(IMAGES_DIR, 'dev-target', 'Dockerfile'), 'utf8')
    .split(/\r?\n/)
    .filter((l) => l.trim() !== '' && !l.trimStart().startsWith('#'));
  expect(lines[0]).toBe('ARG BASE_IMAGE');
  const froms = lines.filter((l) => l.startsWith('FROM '));
  expect(froms).toEqual([
    expect.stringMatching(/^FROM debian:trixie-slim@sha256:[0-9a-f]{64} AS sbuild-tini$/),
    'FROM ${BASE_IMAGE}',
  ]);
  // The same base as the C/C++ image.
  expect(readFileSync(join(IMAGES_DIR, 'dev-cpp', 'Dockerfile'), 'utf8')).toContain(froms[0]!.split(' ')[1]!);
  // The static tini of Debian tini 0.19.0-3+b8 (Task 1 S2b), checked with sha256sum -c.
  const text = lines.join('\n');
  expect(text).toContain('amd64) sum=80362ed0bcdac1fcfbf6614a205a3e399e0f1ae908cbc326d554771f16a513d4 ;;');
  expect(text).toContain('arm64) sum=cfb556e16d88ffa2d1c6d41e2a661e1a52597b279eec234ff5f2002c562c35aa ;;');
  expect(text).toContain('echo "$sum  /usr/bin/tini-static" | sha256sum -c -');
  // That exact version, from an archive that never changes, and from no other source.
  expect(text).toContain('rm /etc/apt/sources.list.d/debian.sources');
  expect(text).toMatch(/http:\/\/snapshot\.debian\.org\/archive\/debian\/\d{8}T\d{6}Z trixie main' > \/etc\/apt\/sources\.list /);
  expect(text).toContain('--no-install-recommends tini=0.19.0-3+b8 ');
  // No RUN in the user's image: after the second FROM, only COPY, ENV, ARG, LABEL and WORKDIR.
  const after = lines.slice(lines.indexOf('FROM ${BASE_IMAGE}') + 1).map((l) => l.split(' ')[0]);
  expect(new Set(after)).toEqual(new Set(['COPY', 'ENV', 'ARG', 'LABEL', 'WORKDIR']));
  expect(lines).toContain('LABEL io.sbuild.dev-image=1 io.sbuild.lang=${DEV_LANG}');
  expect(lines).toContain('COPY --from=sbuild-tini /usr/bin/tini-static /usr/bin/tini');
});

test('overlay tag changes with each input', async () => {
  const recipe = await overlayRecipeHash(IMAGES_DIR);
  expect(recipe).toMatch(/^[0-9a-f]{64}$/);
  const tag = overlayTag(PROJECT, ENV_ID, 'cpp', recipe);
  expect(tag).toMatch(/^sbuild-devenv-5b0d1d6e:[0-9a-f]{12}$/);
  expect(overlayTag(PROJECT, ENV_ID, 'cpp', recipe)).toBe(tag);
  expect(overlayTag(PROJECT, `sha256:${'b'.repeat(64)}`, 'cpp', recipe)).not.toBe(tag);
  expect(overlayTag(PROJECT, ENV_ID, 'rust', recipe)).not.toBe(tag);
  const copy = mkdtempSync(join(tmpdir(), 'sbuild-recipe-'));
  try {
    for (const name of OVERLAY_RECIPE) cpSync(join(IMAGES_DIR, name), join(copy, name), { recursive: true });
    expect(await overlayRecipeHash(copy)).toBe(recipe);
    for (const name of OVERLAY_RECIPE) {
      const file = join(copy, name);
      const bytes = readFileSync(file);
      bytes[0] = bytes[0]! ^ 1;
      writeFileSync(file, bytes);
      const changed = await overlayRecipeHash(copy);
      expect(changed).not.toBe(recipe);
      expect(overlayTag(PROJECT, ENV_ID, 'cpp', changed)).not.toBe(tag);
      bytes[0] = bytes[0]! ^ 1;
      writeFileSync(file, bytes);
    }
  } finally {
    rmSync(copy, { recursive: true, force: true });
  }
  for (const bad of ['sbuild-env-5b0d1d6e:aaaaaaaaaaaa', 'debian', `sha256:${'A'.repeat(64)}`]) {
    expect(() => overlayTag(PROJECT, bad, 'cpp', recipe)).toThrow(TypeError);
  }
  expect(() => overlayTag(PROJECT, ENV_ID, 'cobol' as never, recipe)).toThrow(TypeError);
});

test('overlay build args carry no Dockerfile text', () => {
  const canary = 'RUN echo CANARY-1f2e3d';
  const pin = overlayPinTag(PROJECT);
  const tag = overlayTag(PROJECT, ENV_ID, 'cpp', 'c'.repeat(64));
  const args = overlayBuildArgs({ tag, projectId: PROJECT, pin, lang: 'cpp', imagesDir: IMAGES_DIR, proxy: 'http://proxy.local:3128' });
  expect(args.join('\n')).not.toContain('CANARY');
  expect(canary).toContain('CANARY');
  expect(args[0]).toBe('build');
  expect(args.slice(1, 9)).toEqual(proxyBuildArgs('http://proxy.local:3128'));
  expect(args.slice(9)).toEqual([
    '-t', tag,
    '--label', 'io.sbuild=1',
    '--label', `io.sbuild.project=${PROJECT}`,
    '--label', 'io.sbuild.kind=devenv',
    '--build-arg', `BASE_IMAGE=${pin}`,
    '--build-arg', 'DEV_LANG=cpp',
    '-f', join(IMAGES_DIR, 'dev-target', 'Dockerfile'),
    IMAGES_DIR,
  ]);
  expect(() => overlayBuildArgs({ tag, projectId: PROJECT, pin: 'debian:latest', lang: 'cpp', imagesDir: IMAGES_DIR })).toThrow(TypeError);
  expect(() => overlayBuildArgs({ tag: 'sbuild-dev-cpp:1', projectId: PROJECT, pin, lang: 'cpp', imagesDir: IMAGES_DIR })).toThrow(TypeError);
});

test('probe args', () => {
  const name = probeName(CLONE);
  expect(name).toMatch(/^sbuild-probe-01234567-[0-9a-f]{6}$/);
  const args = probeRunArgs({ name, image: ENV_ID, projectId: PROJECT, seccompProfile: SECCOMP });
  expect(args).toEqual([
    'run', '--rm', '-i', '--network', 'none', '--read-only', '--pids-limit', '16384', '--ulimit', 'core=1',
    '--security-opt', `seccomp=${SECCOMP}`, '--user', '0:0', '--entrypoint', '/bin/sh', ...FIXED_EXEC_ENV,
    '--name', name, '--label', 'io.sbuild=1', '--label', `io.sbuild.project=${PROJECT}`, ENV_ID, '-c', PROBE_SCRIPT,
  ]);
  expect(args).not.toContain('-v');
  expect(args).not.toContain('--mount');
  // A tmpfs would hide what the image has at a path below it.
  expect(args).not.toContain('--tmpfs');
  expect(() => probeRunArgs({ name, image: 'sbuild-devenv-5b0d1d6e:aaaaaaaaaaaa', projectId: PROJECT, seccompProfile: SECCOMP })).toThrow(TypeError);
  expect(() => probeRunArgs({ name: '--privileged', image: ENV_ID, projectId: PROJECT, seccompProfile: SECCOMP })).toThrow(TypeError);
  expect(() => probeRunArgs({ name, image: ENV_ID, projectId: PROJECT, seccompProfile: 'unconfined' })).toThrow(TypeError);
  // The script writes every missing name, in the order PROBE_TOOLS lists them.
  const written = [...PROBE_SCRIPT.matchAll(/echo "missing ([^"]+)"/g)].map((m) => m[1]);
  const looped = /for t in ([a-z0-9 ]+); do command -v/.exec(PROBE_SCRIPT)![1]!.split(' ');
  expect([written[0], ...looped, ...written.slice(2)]).toEqual([...PROBE_TOOLS]);
});

// The shell's own loader decides (its maps); a loader file alone only when a static shell maps none. Linux only, for /bin/sh.
test.skipIf(process.platform !== 'linux')('the probe tells musl from glibc by the loader the shell uses', () => {
  const lines = PROBE_SCRIPT.split('\n');
  const libc = lines.slice(0, lines.indexOf('s=0')).join('\n');
  expect(libc).toContain('/proc/$$/maps');
  expect(libc).toContain('/lib/ld-musl-*.so.1');
  const dir = mkdtempSync(join(tmpdir(), 'sbuild-libc-'));
  try {
    const probe = (maps: string | undefined, muslFile: boolean) => {
      rmSync(join(dir, 'maps'), { force: true });
      rmSync(join(dir, 'ld-musl-x86_64.so.1'), { force: true });
      if (maps !== undefined) writeFileSync(join(dir, 'maps'), maps);
      if (muslFile) writeFileSync(join(dir, 'ld-musl-x86_64.so.1'), '');
      const script = libc.replaceAll('/proc/$$/maps', join(dir, 'maps')).replaceAll('/lib/ld-musl-', `${dir}/ld-musl-`);
      return spawnSync('/bin/sh', ['-c', script], { encoding: 'utf8', input: 'stdin stays for the paths\n' });
    };
    const row = (path: string) => `7236-7237 r--p 00000000 00:67 996788                     ${path}\n`;
    const heap = '5db6-5db7 rw-p 00000000 00:00 0                          [heap]\n';
    const musl = heap + row('/bin/busybox') + row('/lib/ld-musl-x86_64.so.1');
    for (const glibc of ['/usr/lib/x86_64-linux-gnu/libc.so.6', '/lib/aarch64-linux-gnu/ld-linux-aarch64.so.1', '/lib/x86_64-linux-gnu/ld-2.28.so']) {
      // The musl package's loader file beside glibc's does not make it a musl image.
      expect(probe(heap + row('/usr/bin/dash') + row(glibc), true).stdout).toMatch(/^glibc \d+\.\d+\n$/);
    }
    expect(probe(musl, true).stdout).toBe('musl\n');
    expect(probe(musl, false).stdout).toBe('musl\n');
    // Neither loader in the maps, or no maps at all: the file decides.
    for (const none of [heap + row('/bin/busybox'), undefined]) {
      expect(probe(none, true)).toMatchObject({ stdout: 'musl\n', stderr: '' });
      expect(probe(none, false).stdout).toMatch(/^glibc \d+\.\d+\n$/);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// The watch finds VS Code's agent host with `grep -lz` (agent host block design 4): without it the image cannot be used.
// Linux only, like the images: the -z of macOS's grep is another option.
test.skipIf(process.platform !== 'linux')('the probe reports a grep that lacks -o, -l or -z', () => {
  const line = PROBE_SCRIPT.split('\n').filter((l) => l.includes('"missing grep"'));
  expect(line).toHaveLength(1);
  const dir = mkdtempSync(join(tmpdir(), 'sbuild-grep-'));
  try {
    const probe = (path: string) => spawnSync('/bin/sh', ['-c', line[0]!], { encoding: 'utf8', env: { PATH: path } }).stdout;
    const real = '/usr/bin:/bin';
    expect(probe(real)).toBe('');
    for (const flag of ['o', 'l', 'z']) {
      writeFileSync(join(dir, 'grep'), `#!/bin/sh\ncase "$1" in -*${flag}*) exit 2 ;; esac\nPATH=${real} exec grep "$@"\n`);
      chmodSync(join(dir, 'grep'), 0o755);
      expect([flag, probe(`${dir}:${real}`)]).toEqual([flag, 'missing grep\n']);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('probe output', () => {
  expect(parseProbe(0, 'glibc 2.36\ndone\n', 2)).toEqual({ kind: 'ok' });
  expect(parseProbe(0, 'glibc 2.28\r\ndone\r\n', 0)).toEqual({ kind: 'ok' });
  expect(parseProbe(0, 'warning: something\nglibc 2.41\nnote\ndone\n', 1)).toEqual({ kind: 'ok' });
  expect(parseProbe(0, 'musl\ndone\n', 0)).toEqual({ kind: 'stop', codes: ['musl'] });
  expect(parseProbe(0, 'glibc 2.27\ndone\n', 0)).toEqual({ kind: 'stop', codes: ['glibc-old'] });
  expect(parseProbe(0, 'glibc 1.99\ndone\n', 0)).toEqual({ kind: 'stop', codes: ['glibc-old'] });
  expect(parseProbe(0, 'libc-unknown\ndone\n', 0)).toEqual({ kind: 'stop', codes: ['libc-unknown'] });
  expect(parseProbe(0, 'glibc 2.41\nmissing timeout\ndone\n', 0)).toEqual({ kind: 'stop', codes: ['missing:timeout'] });
  expect(parseProbe(0, 'glibc 2.41\nhidden 1\ndone\n', 2)).toEqual({ kind: 'stop', codes: ['hidden:1'] });
  expect(parseProbe(0, 'glibc 2.41\nlink 0\ndone\n', 2)).toEqual({ kind: 'stop', codes: ['link:0'] });
  expect(parseProbe(0, 'musl\nmissing timeout\nlink 0\nhidden 1\ndone\n', 2)).toEqual({
    kind: 'stop',
    codes: ['musl', 'missing:timeout', 'link:0', 'hidden:1'],
  });
  for (const out of [
    'glibc 2.41\n',
    'glibc 2.41\nhidden 7\ndone\n',
    'glibc 2.41\nhidden 2\ndone\n',
    'glibc 2.41\nmissing python\ndone\n',
    'glibc 2.x\ndone\n',
    'done\n',
    'glibc 2.41\nmusl\ndone\n',
    'glibc 2.41\ndone\nlink 0\n',
    '',
  ]) {
    expect(parseProbe(0, out, 2)).toEqual({ kind: 'failed' });
  }
  expect(parseProbe(125, 'glibc 2.41\ndone\n', 0)).toEqual({ kind: 'failed' });
  expect(parseProbe(1, '', 0)).toEqual({ kind: 'failed' });
  expect(parseProbe(126, '', 0)).toEqual({ kind: 'stop', codes: ['no-shell'] });
  expect(parseProbe(127, '', 0)).toEqual({ kind: 'stop', codes: ['no-shell'] });
});

// Task 1 S3: busybox:glibc on five paths (the fifth was /etc).
test('probe lines from a busybox image map to fixed missing names', () => {
  const r = parseProbe(0, 'glibc 2.41\nmissing libstdc++\nmissing bash\nhidden 4\ndone\n', 5);
  expect(r).toEqual({ kind: 'stop', codes: ['missing:libstdc++', 'missing:bash', 'hidden:4'] });
  if (r.kind !== 'stop') return;
  expect(probeStop(r.codes, { caches: 3, writable: 2 })).toEqual({ id: 'devTargetUnsupported', codes: ['missing:libstdc++', 'missing:bash'] });
  expect(unsupportedText(['missing:bash', 'missing:libstdc++'])).toBe('이미지에 없는 도구: libstdc++, bash.');
});

test('each probe code has a fixed description', () => {
  expect(probeCodeText('musl')).toBe('musl(Alpine 등) 이미지는 지원하지 않습니다');
  expect(probeCodeText('no-shell')).toBe('/bin/sh가 없습니다');
  expect(probeCodeText('glibc-old')).toBe('glibc가 2.28보다 오래되었습니다');
  expect(probeCodeText('libc-unknown')).toBe('glibc를 찾지 못했습니다');
  for (const tool of PROBE_TOOLS) expect(probeCodeText(`missing:${tool}`)).toBe(`이미지에 없는 도구: ${tool}`);
  expect(() => probeCodeText('missing:python' as never)).toThrow(TypeError);
  expect(() => probeCodeText('hidden:0')).toThrow(TypeError);
  expect(unsupportedText(['musl', 'missing:tar', 'missing:bash'])).toBe(
    'musl(Alpine 등) 이미지는 지원하지 않습니다. 이미지에 없는 도구: bash, tar.',
  );
  // hidden and link go to their own notices, at the key position: caches first, then writable.
  const counts = { caches: 2, writable: 2 };
  expect(probeStop(['hidden:1'], counts)).toEqual({ id: 'devTargetHiddenContent', at: 'build.caches[1]' });
  expect(probeStop(['hidden:3', 'hidden:2'], counts)).toEqual({ id: 'devTargetHiddenContent', at: 'build.writable[1]' });
  expect(probeStop(['hidden:0', 'link:2'], counts)).toEqual({ id: 'devTargetMountClash', at: 'build.writable[0]' });
  expect(probeStop(['link:2', 'musl'], counts)).toEqual({ id: 'devTargetUnsupported', codes: ['musl'] });
  expect(probeKeyAt(0, { caches: 0, writable: 1 })).toBe('build.writable[0]');
  expect(() => probeKeyAt(4, counts)).toThrow(RangeError);
  // The notice's text names only fixed words.
  expect(devTargetStopText('devTargetUnsupported', { codes: ['musl', 'missing:bash'] })).toBe(
    '대상 환경 이미지로는 편집기 컨테이너를 띄울 수 없습니다: musl(Alpine 등) 이미지는 지원하지 않습니다. 이미지에 없는 도구: bash. ' +
      'Dockerfile이나 schrodinger.yml을 고치려면 이 단추로 여세요.',
  );
});
