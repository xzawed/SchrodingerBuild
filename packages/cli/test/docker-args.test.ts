import { createHash } from 'node:crypto';
import { describe, expect, test } from 'vitest';
import {
  appEnv,
  appMountPaths,
  appRunArgs,
  buildMountPaths,
  buildRunArgs,
  cacheVolumeName,
  DEFAULT_PORT_BIND,
  SECCOMP_FILE,
  helperRunArgs,
  tmpfsVolumeCreateArgs,
  type GuardMount,
  type JobIds,
} from '../src/docker-args.js';
import { GUARD_DEADLINE_S, GUARD_GRACE_S } from '../src/timing.js';
import { SECCOMP_FILE as GENERATED_FILE } from '../../../scripts/lib/seccomp.mjs';

const ids: JobIds = { job: '0123456789ab', projectId: '0f6a1c2e-1111-4222-8333-444455556666', createdAtSec: 1_795_000_000 };
const guard: GuardMount = { kind: 'bind', source: 'C:\\Users\\dev\\sbuild\\dist\\guard\\sbuild-guard-linux-amd64' };
const HELPER_IMAGE = 'sbuild-helper:0.1.0-abcdef012345';
const BUILD_IMAGE = 'sbuild-env-0f6a1c2e:aaaaaaaaaaaa';
const APP_IMAGE = 'sbuild-env-0f6a1c2e:bbbbbbbbbbbb';
const SECCOMP = '/opt/sbuild/dist/seccomp.json';

/** The value after each occurrence of `flag`. */
const values = (args: string[], flag: string) => args.flatMap((a, i) => (a === flag ? [args[i + 1]!] : []));

function helper(mode: 'build' | 'unseal' | 'test', extra: Partial<Parameters<typeof helperRunArgs>[0]> = {}) {
  return helperRunArgs(
    mode === 'build'
      ? { ids, mode, image: HELPER_IMAGE, volume: 'sbuild-build-0123456789ab', cipherDir: 'D:\\clone', sealedDir: 'D:\\clone-sbuild-out', seccompProfile: SECCOMP, ...extra }
      : mode === 'test'
        ? { ids, mode, image: HELPER_IMAGE, volume: 'sbuild-build-0123456789ab', cipherDir: 'D:\\clone', reportsDir: 'D:\\clone-sbuild-out', seccompProfile: SECCOMP, ...extra }
        : { ids, mode, image: HELPER_IMAGE, volume: 'sbuild-run-0123456789ab', bundleDir: 'D:\\out', seccompProfile: SECCOMP, ...extra },
  );
}

function build(extra: Partial<Parameters<typeof buildRunArgs>[0]> = {}) {
  return buildRunArgs({
    ids,
    image: BUILD_IMAGE,
    volume: 'sbuild-build-0123456789ab',
    workdir: '/work/src/services/api',
    caches: [{ volume: cacheVolumeName(ids.projectId, '/cache/cargo'), path: '/cache/cargo' }],
    writable: ['/var/cache/x'],
    network: true,
    guard,
    command: ['cargo', 'build', '--release'],
    seccompProfile: SECCOMP,
    ...extra,
  });
}

function app(extra: Partial<Parameters<typeof appRunArgs>[0]> = {}) {
  return appRunArgs({
    ids,
    image: APP_IMAGE,
    volume: 'sbuild-run-0123456789ab',
    ports: [{ host: 8080, container: 8080, bind: DEFAULT_PORT_BIND }],
    env: { RUST_LOG: 'info' },
    writable: ['/data'],
    networks: [],
    dataVolumes: [],
    guard,
    command: ['./target/release/api'],
    seccompProfile: SECCOMP,
    ...extra,
  });
}

describe('docker arguments', () => {
  test('every kind carries the fixed flags of design 5.8', () => {
    for (const args of [helper('build'), helper('unseal'), helper('test'), build(), app()]) {
      expect(args[0]).toBe('run');
      // Docker keeps the output of an image's health check whatever the log driver is, so none runs.
      for (const flag of ['--rm', '-i', '--read-only', '--no-healthcheck']) expect(args.filter((a) => a === flag)).toEqual([flag]);
      expect(values(args, '--security-opt')).toEqual(['no-new-privileges', `seccomp=${SECCOMP}`]);
      expect(values(args, '--log-driver')).toEqual(['none']);
      expect(values(args, '--cap-drop')).toEqual(['ALL']);
      // WSL pipes core dumps to the host and ignores a limit of 0 for a pipe; 1 makes the kernel drop them (M5-B2 e2e).
      expect(values(args, '--ulimit')).toEqual(['core=1']);
    }
    for (const args of [helper('build'), helper('unseal'), helper('test')]) {
      expect(values(args, '--tmpfs')).toEqual(['/tmp']);
      expect(args).not.toContain('--init');
      expect(args).not.toContain('--entrypoint');
      expect(args.at(-1)).toBe(HELPER_IMAGE);
    }
    // Docker mounts a tmpfs noexec unless told otherwise; builds run tools from /tmp and /root.
    expect(values(build(), '--tmpfs')).toEqual(['/tmp:exec', '/root:exec', '/var/cache/x:exec']);
    expect(values(app(), '--tmpfs')).toEqual(['/tmp:exec', '/root:exec', '/data:exec']);
    for (const args of [build(), app()]) expect(args).toContain('--init');
  });

  test('no docker option outside the design set appears, so nothing widens the container', () => {
    const valueless = new Set(['--rm', '-i', '--read-only', '--init', '--no-healthcheck']);
    const withValue = new Set([
      '--security-opt', '--log-driver', '--cap-drop', '--ulimit', '--cap-add', '--network', '--tmpfs',
      '--name', '--label', '--mount', '--workdir', '--entrypoint', '--publish', '--env', '--env-file',
    ]);
    /** Reads `docker run` as docker does: an option with its value if it takes one, up to the first argument that is no option, the image. */
    const read = (args: string[]) => {
      const outside: string[] = [];
      let i = 1;
      for (; args[i]?.startsWith('-') === true; i++) {
        if (withValue.has(args[i]!)) i++;
        else if (!valueless.has(args[i]!)) outside.push(args[i]!);
      }
      return { outside, image: args[i] };
    };
    const cases: [string[], string][] = [
      [helper('build'), HELPER_IMAGE],
      [helper('unseal'), HELPER_IMAGE],
      [helper('test'), HELPER_IMAGE],
      [build(), BUILD_IMAGE],
      [build({ network: false }), BUILD_IMAGE],
      [app({ networks: ['backend'], dataVolumes: [{ source: 'pgdata', target: '/var/lib/data' }], envFile: true }), APP_IMAGE],
    ];
    for (const [args, image] of cases) {
      expect(read(args)).toEqual({ outside: [], image });
      // Another option is found wherever it stands: after a flag that takes no value, after a value, or last.
      for (let at = 1; at <= args.indexOf(image); at++) {
        if (withValue.has(args[at - 1]!)) continue;
        for (const extra of ['--privileged', '--pid=host', '--device=/dev/kvm', '-P']) {
          expect(read(args.toSpliced(at, 0, extra)).outside, `${extra} after ${args[at - 1]}`).toEqual([extra]);
        }
      }
    }
  });

  // Seccomp plan Task 3: a process could lower its soft core limit to 0 and its crash dump reached the host through WSL.
  test('every container gets the seccomp profile right after no-new-privileges', () => {
    for (const args of [helper('build'), helper('unseal'), helper('test'), build(), app()]) {
      const at = args.indexOf('no-new-privileges');
      expect(args.slice(at - 1, at + 3)).toEqual(['--security-opt', 'no-new-privileges', '--security-opt', `seccomp=${SECCOMP}`]);
    }
  });

  test('an empty, NUL, relative or unconfined seccomp value is refused', () => {
    for (const bad of ['', '/a\0b', 'seccomp.json', 'unconfined']) {
      expect(() => helper('build', { seccompProfile: bad }), JSON.stringify(bad)).toThrow(new TypeError('invalid seccompProfile'));
      expect(() => helper('unseal', { seccompProfile: bad })).toThrow(new TypeError('invalid seccompProfile'));
      expect(() => build({ seccompProfile: bad })).toThrow(new TypeError('invalid seccompProfile'));
      expect(() => app({ seccompProfile: bad })).toThrow(new TypeError('invalid seccompProfile'));
    }
  });

  test('the profile file name is the one the generator writes', () => {
    expect(SECCOMP_FILE).toBe(GENERATED_FILE);
  });

  test('the mount paths of a build and an app container are the targets in their arguments, the guard aside', () => {
    const targets = (args: string[]) =>
      [
        ...values(args, '--tmpfs').map((v) => v.replace(/:exec$/, '')),
        ...values(args, '--mount').map((m) => /(?:^|,)target=([^,]+)/.exec(m)![1]!),
      ]
        .filter((path) => !path.startsWith('/.sbuild'))
        .sort();
    const caches = [{ volume: 'sbuild-cache-x', path: '/cache/a' }, { volume: 'sbuild-cache-y', path: '/cache/b' }];
    const writable = ['/var/cache/x', '/data'];
    const dataVolumes = [{ source: 'pgdata', target: '/var/lib/data' }];

    expect(buildMountPaths({ caches, writable }).sort()).toEqual(targets(build({ caches, writable })));
    expect(appMountPaths({ writable, dataVolumes }).sort()).toEqual(targets(app({ writable, dataVolumes })));
  });

  test('the app cannot join the host network or none', () => {
    for (const network of ['host', 'none', 'HOST']) expect(() => app({ networks: [network] }), network).toThrow(TypeError);
  });

  test('the test helper mounts the work volume, the clone read-only and the reports folder, and adds CHOWN', () => {
    const args = helper('test');
    expect(values(args, '--cap-add')).toEqual(['DAC_OVERRIDE', 'CHOWN']);
    expect(values(args, '--mount')).toEqual([
      'type=volume,source=sbuild-build-0123456789ab,target=/work',
      'type=bind,source=D:\\clone,target=/cipher,readonly',
      'type=bind,source=D:\\clone-sbuild-out,target=/reports',
    ]);
    expect(values(args, '--label')).toContain('io.sbuild.kind=build');
    expect(values(args, '--network')).toEqual(['none']);
    expect(args.at(-1)).toBe(HELPER_IMAGE);
    // The same fixed flags as every other helper.
    for (const flag of ['--rm', '-i', '--read-only']) expect(args).toContain(flag);
    expect(values(args, '--ulimit')).toEqual(['core=1']);
    expect(values(args, '--security-opt')).toEqual(['no-new-privileges', `seccomp=${SECCOMP}`]);
    // Each host folder is required.
    expect(() => helper('test', { reportsDir: undefined })).toThrow(new TypeError('invalid reportsDir'));
    expect(() => helper('test', { cipherDir: undefined })).toThrow(new TypeError('invalid cipherDir'));
    expect(() => helper('test', { reportsDir: 'a\0b' })).toThrow(new TypeError('invalid reportsDir'));
  });

  test('build and unseal helpers do not get CHOWN', () => {
    for (const args of [helper('build'), helper('unseal')]) expect(values(args, '--cap-add')).not.toContain('CHOWN');
    for (const args of [build(), app()]) expect(values(args, '--cap-add')).toEqual([]);
  });

  test('only the helper adds DAC_OVERRIDE and only the helper has network none', () => {
    expect(values(helper('build'), '--cap-add')).toEqual(['DAC_OVERRIDE']);
    expect(values(helper('unseal'), '--cap-add')).toEqual(['DAC_OVERRIDE']);
    expect(values(helper('build'), '--network')).toEqual(['none']);
    expect(values(helper('unseal'), '--network')).toEqual(['none']);
    for (const args of [build(), app()]) {
      expect(values(args, '--cap-add')).toEqual([]);
      expect(values(args, '--network')).toEqual([]);
    }
    expect(values(build({ network: false }), '--network')).toEqual(['none']);
    expect(values(app({ networks: ['backend', 'db-net'] }), '--network')).toEqual(['backend', 'db-net']);
  });

  test('build and app run under --init with the guard as entrypoint and the command after --', () => {
    const guardArgs = ['-deadline', `${GUARD_DEADLINE_S}s`, '-grace', `${GUARD_GRACE_S}s`, '--'];
    const b = build();
    expect(values(b, '--entrypoint')).toEqual(['/.sbuild/sbuild-guard']);
    expect(b.slice(b.indexOf(BUILD_IMAGE))).toEqual([BUILD_IMAGE, ...guardArgs, 'cargo', 'build', '--release']);
    expect(values(b, '--workdir')).toEqual(['/work/src/services/api']);
    expect(values(b, '--mount')).toContain(`type=bind,source=${guard.source},target=/.sbuild/sbuild-guard,readonly`);
    const a = app({ command: ['./api', '--', '--flag'] });
    expect(values(a, '--entrypoint')).toEqual(['/.sbuild/sbuild-guard']);
    expect(a.slice(a.indexOf(APP_IMAGE))).toEqual([APP_IMAGE, ...guardArgs, './api', '--', '--flag']);
    expect(values(a, '--workdir')).toEqual(['/app']);
    const fromVolume = build({ guard: { kind: 'volume', source: 'sbuild-guard-0123456789ab' } });
    expect(values(fromVolume, '--mount')).toContain('type=volume,source=sbuild-guard-0123456789ab,target=/.sbuild,readonly');
  });

  test('the app volume is read-only and ports bind 127.0.0.1 by default', () => {
    expect(DEFAULT_PORT_BIND).toBe('127.0.0.1');
    const a = app();
    expect(values(a, '--mount')).toContain('type=volume,source=sbuild-run-0123456789ab,target=/app,readonly');
    expect(values(a, '--publish')).toEqual(['127.0.0.1:8080:8080']);
    expect(values(a, '--env')).toEqual(['RUST_LOG=info']);
    expect(values(build(), '--mount')).toContain('type=volume,source=sbuild-build-0123456789ab,target=/work');
    expect(values(app({ ports: [{ host: 9000, container: 80, bind: '::1' }] }), '--publish')).toEqual(['[::1]:9000:80']);
    expect(values(app({ ports: [{ host: 9000, container: 80, bind: '0.0.0.0' }] }), '--publish')).toEqual(['0.0.0.0:9000:80']);
    expect(values(app({ dataVolumes: [{ source: 'pgdata', target: '/var/lib/data' }] }), '--mount')).toContain(
      'type=volume,source=pgdata,target=/var/lib/data',
    );
  });

  test('binds use --mount type=bind and the bundle is mounted as its folder', () => {
    for (const args of [helper('build'), helper('unseal'), build(), app()]) {
      expect(args).not.toContain('-v');
      expect(args).not.toContain('--volume');
    }
    expect(values(helper('build'), '--mount')).toEqual([
      'type=volume,source=sbuild-build-0123456789ab,target=/work',
      'type=bind,source=D:\\clone,target=/cipher,readonly',
      'type=bind,source=D:\\clone-sbuild-out,target=/sealed',
    ]);
    expect(values(helper('unseal'), '--mount')).toEqual([
      'type=volume,source=sbuild-run-0123456789ab,target=/app',
      'type=bind,source=D:\\out,target=/bundle,readonly',
    ]);
    // A comma or quote in a host path is quoted as CSV, so it cannot start another mount option.
    const odd = helper('unseal', { bundleDir: 'D:\\a,type=bind,source=C:\\' });
    expect(values(odd, '--mount')[1]).toBe('type=bind,"source=D:\\a,type=bind,source=C:\\",target=/bundle,readonly');
    const quoted = helper('build', { sealedDir: '/home/dev/out "x"' });
    expect(values(quoted, '--mount')[2]).toBe('type=bind,"source=/home/dev/out ""x""",target=/sealed');
  });

  test('an env file reaches docker as a descriptor, with only the other variables in the arguments', () => {
    const a = app({ env: { SHOWN: 'yes' }, envFile: true });
    expect(values(a, '--env-file')).toEqual(['/dev/fd/3']);
    expect(values(a, '--env')).toEqual(['SHOWN=yes']);
    expect(a.indexOf('--env-file')).toBeLessThan(a.indexOf(APP_IMAGE));
    expect(app()).not.toContain('--env-file');
  });

  test('names and labels come only from JobIds', () => {
    const marker = 'zzmarkerzz';
    const all = [
      build({ command: [marker], writable: [`/${marker}`], caches: [{ volume: cacheVolumeName(ids.projectId, `/${marker}`), path: `/${marker}/c` }] }),
      app({ command: [marker], env: { M: marker }, writable: [`/${marker}`], networks: [marker], dataVolumes: [{ source: marker, target: `/${marker}/d` }] }),
      helper('build'),
      helper('unseal'),
      tmpfsVolumeCreateArgs('sbuild-build-0123456789ab', ids, 'build', 2 ** 31),
    ];
    for (const args of all) {
      for (const v of [...values(args, '--name'), ...values(args, '--label')]) expect(v).not.toContain(marker);
    }
    const labels = (kind: string) => ['io.sbuild=1', `io.sbuild.project=${ids.projectId}`, `io.sbuild.kind=${kind}`, 'io.sbuild.job=0123456789ab'];
    expect(values(helper('build'), '--name')).toEqual(['sbuild-helper-0123456789ab']);
    expect(values(build(), '--name')).toEqual(['sbuild-build-0123456789ab']);
    expect(values(app(), '--name')).toEqual(['sbuild-app-0123456789ab']);
    expect(values(helper('build'), '--label')).toEqual(labels('build'));
    expect(values(helper('unseal'), '--label')).toEqual(labels('run'));
    expect(values(build(), '--label')).toEqual(labels('build'));
    expect(values(app(), '--label')).toEqual(labels('run'));
  });

  test('a tmpfs volume carries its size, mode, labels and creation time', () => {
    expect(tmpfsVolumeCreateArgs('sbuild-run-0123456789ab', ids, 'run', 4 * 2 ** 30)).toEqual([
      'volume',
      'create',
      '--driver',
      'local',
      '--opt',
      'type=tmpfs',
      '--opt',
      'device=tmpfs',
      '--opt',
      `o=size=${4 * 2 ** 30},mode=0755`,
      '--label',
      'io.sbuild=1',
      '--label',
      `io.sbuild.project=${ids.projectId}`,
      '--label',
      'io.sbuild.kind=run',
      '--label',
      'io.sbuild.job=0123456789ab',
      '--label',
      `io.sbuild.created=${ids.createdAtSec}`,
      'sbuild-run-0123456789ab',
    ]);
  });

  test('a cache volume is named by the project and a hash of its path, and labelled when docker creates it', () => {
    const hash = createHash('sha256').update('/cache/cargo').digest('hex').slice(0, 12);
    expect(cacheVolumeName(ids.projectId, '/cache/cargo')).toBe(`sbuild-cache-0f6a1c2e-${hash}`);
    expect(cacheVolumeName(ids.projectId, '/cache/go')).not.toBe(cacheVolumeName(ids.projectId, '/cache/cargo'));
    expect(cacheVolumeName('7a6b5c4d-2222-4333-8444-555566667777', '/cache/cargo')).not.toBe(cacheVolumeName(ids.projectId, '/cache/cargo'));
    const cache = values(build(), '--mount').find((m) => m.includes('target=/cache/cargo'));
    expect(cache).toBe(
      `type=volume,source=sbuild-cache-0f6a1c2e-${hash},target=/cache/cargo,` +
        `volume-label=io.sbuild=1,volume-label=io.sbuild.project=${ids.projectId},volume-label=io.sbuild.kind=cache`,
    );
  });

  test('arguments that break a rule are refused before docker sees them', () => {
    const bad: (() => unknown)[] = [
      () => build({ command: [] }),
      () => build({ command: ['a\u0000b'] }),
      () => build({ writable: ['/work/x'] }),
      () => build({ writable: ['/a', '/a'] }),
      () => build({ caches: [{ volume: 'sbuild-cache-x', path: '/app/c' }] }),
      () => build({ workdir: '/elsewhere' }),
      () => build({ image: '-v' }),
      () => app({ dataVolumes: [{ source: 'pgdata', target: '/app/data' }] }),
      () => app({ dataVolumes: [{ source: 'bad name', target: '/data2' }] }),
      () => app({ ports: [{ host: 0, container: 80, bind: '127.0.0.1' }] }),
      () => app({ ports: [{ host: 80, container: 80, bind: '127.0.0.1:9' }] }),
      () => app({ env: { SBUILD_X: '1' } }),
      () => app({ networks: ['bad name'] }),
      () => helper('build', { ids: { ...ids, job: 'XYZ' } }),
      () => helper('build', { cipherDir: undefined }),
      () => helper('unseal', { bundleDir: '' }),
      () => tmpfsVolumeCreateArgs('other-name', ids, 'build', 1024),
      () => tmpfsVolumeCreateArgs('sbuild-build-0123456789ab', ids, 'build', 1.5),
      () => cacheVolumeName(ids.projectId, 'relative'),
    ];
    for (const call of bad) expect(call).toThrow(TypeError);
  });
});

describe('the environment of the app container', () => {
  const NONE = { bundle: {}, files: {}, flags: {} };

  test('on Linux and macOS the values of the bundle and of --env-file go to the env file, and -e to the arguments', () => {
    for (const platform of ['linux', 'darwin'] as const) {
      const env = appEnv(
        { bundle: { MODE: 'bundle', LEVEL: 'bundle', ONLY: 'bundle' }, files: { MODE: 'file', LEVEL: 'file', DB_PASSWORD: 'p w=1 #"$x' }, flags: { MODE: 'flag' } },
        platform,
      );

      // -e wins over --env-file, which wins over the bundle, and no key is given twice.
      expect(env, platform).toEqual({ env: { MODE: 'flag' }, envFile: 'LEVEL=file\nONLY=bundle\nDB_PASSWORD=p w=1 #"$x\n' });
    }
  });

  test('on Windows every value stays in the arguments, with the same precedence', () => {
    expect(appEnv({ bundle: { MODE: 'bundle', ONLY: 'bundle' }, files: { MODE: 'file', LEVEL: 'file' }, flags: { LEVEL: 'flag' } }, 'win32')).toEqual({
      env: { MODE: 'file', ONLY: 'bundle', LEVEL: 'flag' },
    });
  });

  test('there is no env file when nothing would be in it', () => {
    expect(appEnv(NONE, 'linux')).toEqual({ env: {} });
    expect(appEnv({ ...NONE, flags: { A: '1' } }, 'linux')).toEqual({ env: { A: '1' } });
  });

  // docker's reader (docker/cli pkg/kvfile): one line each, no quoting, a \r before the line break dropped, 64 KiB a line.
  test('a value docker cannot read back from an env file stays in the arguments', () => {
    const fits = { A: '', B: ' lead and trail ', C: 'x\ry', D: '#not a comment', E: '"quoted" \\n', F: '한글 \u2028', G: 'x'.repeat(64 * 1024 - 3) };
    const not = { LINES: 'a\nb', CR: 'x\r', LONG: 'x'.repeat(64 * 1024 - 5), WIDE: '한'.repeat(22 * 1024) };

    const { env, envFile } = appEnv({ ...NONE, bundle: { ...fits, ...not } }, 'linux');

    expect(env).toEqual(not);
    expect(envFile).toBe(
      Object.entries(fits)
        .map(([k, v]) => `${k}=${v}\n`)
        .join(''),
    );
    for (const line of envFile!.split('\n')) expect(Buffer.byteLength(line) + 1).toBeLessThanOrEqual(64 * 1024);
  });

  test('a key or a value the rules refuse is refused before it is written anywhere', () => {
    for (const bad of [{ SBUILD_X: '1' }, { 'A B': '1' }, { '#A': '1' }, { ' A': '1' }, { '': '1' }, { A: 'a\0b' }]) {
      for (const from of ['bundle', 'files', 'flags'] as const) {
        expect(() => appEnv({ ...NONE, [from]: bad }, 'linux'), JSON.stringify(bad)).toThrow(new TypeError('invalid env'));
      }
    }
  });
});
