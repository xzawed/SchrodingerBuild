import { createHash } from 'node:crypto';
import { chmod, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { describe, expect, test, vi } from 'vitest';
import { DockerUnavailableError, type DockerPort } from '../src/docker.js';
import { ensureEnvImage, ensureHelperImage, envImageTag, guardBinary, guardMountFor, helperImageTag } from '../src/images.js';
import { useTempDirs } from './helper-fixtures.js';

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

    const id = ensureEnvImage(docker, PROJECT, 'FROM alpine\n', false, screen);
    await vi.waitFor(() => expect(shown).toContain('#1 [1/2] FROM'));
    finish();

    expect(await id).toBe('sha256:abc');
    expect(shown).toBe('환경 이미지를 만듭니다. 베이스 이미지를 처음 받을 때는 몇 분 걸릴 수 있습니다.\n#1 [1/2] FROM docker.io/library/alpine\n');
  });

  test('the env image tag is the project and a hash of its Dockerfile', () => {
    const hash = createHash('sha256').update('FROM alpine\n').digest('hex').slice(0, 12);
    expect(envImageTag(PROJECT, 'FROM alpine\n')).toBe(`sbuild-env-0f6a1c2e:${hash}`);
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
