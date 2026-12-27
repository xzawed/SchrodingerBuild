import { createHash } from 'node:crypto';
import { chmod, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { describe, expect, test } from 'vitest';
import { DockerUnavailableError, type DockerPort } from '../src/docker.js';
import { ensureEnvImage, ensureHelperImage, guardBinary, guardMountFor, helperImageTag } from '../src/images.js';
import { until, useTempDirs } from './helper-fixtures.js';

const tempDir = useTempDirs();
const PROJECT = '0f6a1c2e-1111-4222-8333-444455556666';

async function helperDir(js = 'console.log(1)', dockerfile = 'FROM node\n') {
  const dir = await tempDir();
  await writeFile(join(dir, 'helper.mjs'), js);
  await writeFile(join(dir, 'Dockerfile'), dockerfile);
  return dir;
}

describe('images', () => {
  test('the helper tag is the CLI version and a hash of helper.mjs and the Dockerfile', async () => {
    const dir = await helperDir();
    const hash = createHash('sha256').update('console.log(1)').update('FROM node\n').digest('hex').slice(0, 12);

    expect(await helperImageTag(dir, '0.1.0')).toBe(`sbuild-helper:0.1.0-${hash}`);
    expect(await helperImageTag(await helperDir('console.log(2)'), '0.1.0')).not.toBe(`sbuild-helper:0.1.0-${hash}`);
    expect(await helperImageTag(await helperDir(undefined, 'FROM node:22\n'), '0.1.0')).not.toBe(`sbuild-helper:0.1.0-${hash}`);
  });

  test('ensureHelperImage builds from the helper folder only when the tag is missing', async () => {
    const dir = await helperDir();
    const calls: string[][] = [];
    let present = false;
    const docker: DockerPort = {
      async run(args) {
        calls.push(args);
        if (args[0] === 'image') return present ? { code: 0, stdout: 'sha256:x\n', stderr: '' } : { code: 1, stdout: '', stderr: '' };
        present = true;
        return { code: 0, stdout: '', stderr: '' };
      },
      spawn() {
        throw new Error('no');
      },
    };

    const tag = await ensureHelperImage(docker, dir, '0.1.0');
    await ensureHelperImage(docker, dir, '0.1.0');

    const builds = calls.filter((a) => a[0] === 'build');
    expect(builds).toEqual([['build', '-t', tag, '--label', 'io.sbuild=1', dir]]);
  });

  test('ensureHelperImage says on screen that it builds, and nothing once the image is there', async () => {
    const dir = await helperDir();
    let present = false;
    const docker: DockerPort = {
      async run(args) {
        if (args[0] === 'image') return present ? { code: 0, stdout: 'sha256:x\n', stderr: '' } : { code: 1, stdout: '', stderr: '' };
        present = true;
        return { code: 0, stdout: '', stderr: '' };
      },
      spawn() {
        throw new Error('no');
      },
    };
    const screen = new PassThrough();
    let shown = '';
    screen.on('data', (d: Buffer) => (shown += d.toString()));

    await ensureHelperImage(docker, dir, '0.1.0', screen);
    expect(shown).toBe('도우미 이미지를 만듭니다(이 CLI 판에서 한 번).\n');
    await ensureHelperImage(docker, dir, '0.1.0', screen);
    expect(shown).toBe('도우미 이미지를 만듭니다(이 CLI 판에서 한 번).\n');
  });

  test("ensureEnvImage shows docker build's output while the build still runs", async () => {
    let finish!: () => void;
    const finished = new Promise<void>((r) => (finish = r));
    let built = false;
    const docker: DockerPort = {
      async run(args, _input, screen) {
        if (args.includes('{{json .Config}}')) return { code: 0, stdout: '{}\n', stderr: '' };
        if (args[0] === 'image') return built ? { code: 0, stdout: 'sha256:abc\n', stderr: '' } : { code: 1, stdout: '', stderr: '' };
        screen?.write('#1 [1/2] FROM docker.io/library/alpine\n');
        await finished;
        built = true;
        return { code: 0, stdout: '', stderr: '#1 [1/2] FROM docker.io/library/alpine\n' };
      },
      spawn() {
        throw new Error('no');
      },
    };
    const screen = new PassThrough();
    let shown = '';
    screen.on('data', (d: Buffer) => (shown += d.toString()));

    const id = ensureEnvImage(docker, PROJECT, 'FROM alpine\n', [], false, screen);
    await until(() => expect(shown).toContain('#1 [1/2] FROM'));
    finish();

    expect(await id).toBe('sha256:abc');
    expect(shown).toBe('환경 이미지를 만듭니다. 베이스 이미지를 처음 받을 때는 몇 분 걸릴 수 있습니다.\n#1 [1/2] FROM docker.io/library/alpine\n');
  });

  test('the signal reaches every docker call, and an abort is not an image error', async () => {
    const dir = await helperDir();
    const make: [string, (docker: DockerPort, signal: AbortSignal) => Promise<string>][] = [
      ['helper', (docker, signal) => ensureHelperImage(docker, dir, '0.1.0', undefined, signal)],
      ['env', (docker, signal) => ensureEnvImage(docker, PROJECT, 'FROM alpine\n', [], false, new PassThrough(), signal)],
    ];
    for (const [name, ensure] of make) {
      const ac = new AbortController();
      const reason = new Error('cancelled');
      let built = false;
      const signals: (AbortSignal | undefined)[] = [];
      const docker: DockerPort = {
        async run(args, _input, _screen, signal) {
          signals.push(signal);
          if (args.includes('{{json .Config}}')) return { code: 0, stdout: '{}\n', stderr: '' };
          if (args[0] === 'image') return built ? { code: 0, stdout: 'sha256:abc\n', stderr: '' } : { code: 1, stdout: '', stderr: '' };
          built = true;
          return { code: 0, stdout: '', stderr: '' };
        },
        spawn() {
          throw new Error('no');
        },
      };
      await ensure(docker, ac.signal);
      expect(signals.length, name).toBeGreaterThan(1);
      expect(signals.every((s) => s === ac.signal), name).toBe(true);

      const aborted: DockerPort = { ...docker, run: () => Promise.reject(reason) };
      await expect(ensure(aborted, ac.signal), name).rejects.toBe(reason);
    }
  });

  describe('the volumes an environment image declares', () => {
    const ID = `sha256:${'a'.repeat(64)}`;
    const MOUNTED = ['/work', '/tmp', '/root', '/data', '/cache/x'];

    /** A docker whose environment image exists already, or appears with the first build, and that answers `config` for it. */
    function dockerWith(config: { code?: number; stdout: string }, present = true) {
      const calls: string[][] = [];
      const docker: DockerPort = {
        async run(args) {
          calls.push(args);
          if (args[0] === 'build') {
            present = true;
            return { code: 0, stdout: '', stderr: '' };
          }
          if (args.includes('{{.Id}}')) return present ? { code: 0, stdout: `${ID}\n`, stderr: '' } : { code: 1, stdout: '\n', stderr: '' };
          return { code: config.code ?? 0, stdout: config.stdout, stderr: '' };
        },
        spawn() {
          throw new Error('no');
        },
      };
      return { docker, calls };
    }
    const declaring = (...paths: string[]) => ({ stdout: `${JSON.stringify({ Env: ['A=b'], Volumes: Object.fromEntries(paths.map((p) => [p, {}])) })}\n` });
    const ensure = (docker: DockerPort, rebuild = false) => ensureEnvImage(docker, PROJECT, 'FROM alpine\n', MOUNTED, rebuild, new PassThrough());

    test('an image is asked by its ID, whether it was just built or was there already', async () => {
      for (const present of [true, false]) {
        const { docker, calls } = dockerWith({ stdout: '{"Env":["A=b"]}\n' }, present);
        expect(await ensure(docker)).toBe(ID);
        expect(calls.at(-1), String(present)).toEqual(['image', 'inspect', '--format', '{{json .Config}}', ID]);

        const declares = dockerWith(declaring('/elsewhere'), present);
        await expect(ensure(declares.docker), String(present)).rejects.toMatchObject({ code: 'ENV_VOLUME' });
        expect(declares.calls.some((a) => a[0] === 'build')).toBe(!present);
      }
    });

    test('none, or only paths the container mounts itself, is accepted however the path is written', async () => {
      const accepted = [
        { stdout: '{}\n' },
        { stdout: '{"Volumes":null}\n' },
        { stdout: '{"Volumes":{}}\n' },
        declaring('/data', '/cache/x', '/tmp', '/root', '/work'),
        ...['/data/', '//data', '/data//', '/./data', '/data/.', '/cache//x/'].map((path) => declaring(path)),
      ];
      for (const config of accepted) expect(await ensure(dockerWith(config).docker), config.stdout).toBe(ID);
    });

    test('a path that is not exactly a mount is refused, one below a mount included', async () => {
      for (const path of ['/root/.m2', '/data/sub', '/dat', '/database', '/cache', '/Data', 'data', '', '/', '/app', '/.sbuild']) {
        await expect(ensure(dockerWith(declaring('/data', path)).docker), JSON.stringify(path)).rejects.toMatchObject({ code: 'ENV_VOLUME' });
      }
    });

    test('an answer that does not say which volumes there are is refused', async () => {
      const odd = [
        { code: 1, stdout: '\n' },
        { code: 1, stdout: '{}\n' },
        ...['', '\n', 'null\n', '[]\n', '"x"\n', '{', '{"Volumes":["/data"]}\n', '{"Volumes":"/data"}\n', '{"Volumes":false}\n'].map((stdout) => ({ stdout })),
      ];
      for (const config of odd) await expect(ensure(dockerWith(config).docker), JSON.stringify(config)).rejects.toMatchObject({ code: 'ENV_INSPECT' });
    });

    test('a rebuild ignores the build cache and asks the registry for the base; any other build does neither', async () => {
      const labels = ['--label', 'io.sbuild=1', '--label', `io.sbuild.project=${PROJECT}`, '-'];
      const tag = expect.stringMatching(/^sbuild-env-0f6a1c2e:[0-9a-f]{12}$/);
      const again = dockerWith({ stdout: '{}\n' });
      await ensure(again.docker, true);
      expect(again.calls.filter((a) => a[0] === 'build')).toEqual([['build', '--no-cache', '--pull', '-t', tag, ...labels]]);

      const first = dockerWith({ stdout: '{}\n' }, false);
      await ensure(first.docker);
      expect(first.calls.filter((a) => a[0] === 'build')).toEqual([['build', '-t', tag, ...labels]]);
    });
  });

  // A Linux host bind-mounts the guard as the containers' entrypoint; Docker Desktop on Windows shows
  // every host file as 0777, so there is nothing to check there.
  test.skipIf(process.platform === 'win32')('on a POSIX host a guard that others cannot execute is refused with a fix', async () => {
    const dir = await tempDir();
    const path = join(dir, 'sbuild-guard-linux-amd64');
    await writeFile(path, 'x');
    await chmod(path, 0o644);

    await expect(guardBinary(dir, 'x86_64')).rejects.toMatchObject({ code: 'GUARD_MODE' });

    await chmod(path, 0o755);
    expect(await guardBinary(dir, 'x86_64')).toBe(path);
  });

  test('a docker that does not answer is DockerUnavailableError, not an unsupported architecture', async () => {
    const dir = await tempDir();
    await writeFile(join(dir, 'sbuild-guard-linux-amd64'), 'x', { mode: 0o755 });
    const down: DockerPort = {
      async run() {
        return { code: 1, stdout: '', stderr: 'Cannot connect to the Docker daemon' };
      },
      spawn() {
        throw new Error('no');
      },
    };

    await expect(guardMountFor(down, dir)).rejects.toBeInstanceOf(DockerUnavailableError);
  });

  test('the guard binary follows the docker architecture, and a missing one says how to build it', async () => {
    const dir = await tempDir();
    await writeFile(join(dir, 'sbuild-guard-linux-amd64'), 'x', { mode: 0o755 });
    await writeFile(join(dir, 'sbuild-guard-linux-arm64'), 'x', { mode: 0o755 });

    expect(await guardBinary(dir, 'x86_64')).toBe(join(dir, 'sbuild-guard-linux-amd64'));
    expect(await guardBinary(dir, 'amd64')).toBe(join(dir, 'sbuild-guard-linux-amd64'));
    expect(await guardBinary(dir, 'aarch64')).toBe(join(dir, 'sbuild-guard-linux-arm64'));
    // `docker info --format {{.Architecture}}` ends its answer with a newline.
    expect(await guardBinary(dir, 'x86_64\n')).toBe(join(dir, 'sbuild-guard-linux-amd64'));
    await expect(guardBinary(dir, 'riscv64')).rejects.toMatchObject({ code: 'GUARD_ARCH' });
    await expect(guardBinary(await tempDir(), 'x86_64')).rejects.toMatchObject({ code: 'GUARD_MISSING' });
  });
});
