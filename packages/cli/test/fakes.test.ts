import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { expect, test } from 'vitest';
import { everyText, harness } from './command-fixtures.js';
import { FakeDocker } from './fake-docker.js';
import { newKeys, until, useTempDirs, writeFiles } from './helper-fixtures.js';
import { findSecrets } from './secret-search.js';

// What the other tests lean on: a search that finds nothing, or a fake that keeps its folders, would pass unseen.

const tempDir = useTempDirs();

let left: string | undefined;

test("the fake docker's volume rm deletes the volume's folder", async () => {
  const docker = new FakeDocker();
  await docker.run(['volume', 'create', 'sbuild-run-0123456789ab']);
  const folder = docker.volumes.get('sbuild-run-0123456789ab')!;
  await writeFiles(folder, { 'out/app': 'plaintext' });

  expect((await docker.run(['volume', 'rm', 'sbuild-run-0123456789ab'])).code).toBe(0);

  expect(existsSync(folder)).toBe(false);
  await docker.run(['volume', 'create', 'sbuild-build-0123456789ab']);
  left = docker.volumes.get('sbuild-build-0123456789ab')!;
  await writeFiles(left, { 'src/main.txt': 'plaintext' });
});

test('a volume folder that a test left is gone after it', () => {
  expect(left).toBeDefined();
  expect(existsSync(left!)).toBe(false);
});

test('the search finds a secret as bytes, hex, base64 and base64url, and says where', () => {
  // These bytes hold a + and a / in base64, so base64url differs.
  const key = Buffer.concat([Buffer.from([0xfb, 0xef, 0xff]), randomBytes(29)]);
  const texts = {
    arguments: `run\0--label\0x=${key.toString('base64url')}`,
    input: `ENV K=${key.toString('base64')}`,
    'helper stdin': `ping\n${key.toString('latin1')}`,
    stdout: `${key.toString('hex')} ${key.toString('hex').toUpperCase()}`,
    stderr: 'nothing here',
  };

  expect(findSecrets([randomBytes(32), key], texts)).toEqual(['arguments: base64url', 'input: base64', 'helper stdin: bytes', 'stdout: hex', 'stdout: HEX']);
  // A buffer that was zeroed before the search would match nothing, or everything.
  expect(() => findSecrets([Buffer.alloc(32)], texts)).toThrow('nothing to look for');
  expect(() => findSecrets([], texts)).toThrow('nothing to look for');
});

test('the search sees the bytes that a command wrote to the screen, also those that are no text', async () => {
  const h = await harness(newKeys(), tempDir);
  // 0xff and 0xc0 are never part of UTF-8, so a decoded screen does not hold this key.
  const key = Buffer.concat([Buffer.from([0xff, 0xc0]), randomBytes(30)]);

  h.deps.stdout.write(key);
  h.deps.stderr.write('봉인 파일: ');
  h.deps.stderr.write(key.subarray(0, 7));
  h.deps.stderr.write(key.subarray(7));

  await until(() => expect(findSecrets([key], everyText(h))).toEqual(['stdout: bytes', 'stderr: bytes']));
});

test('the fake docker keeps what it was given: arguments, inputs, the env file and each stdin', async () => {
  const docker = new FakeDocker();
  await docker.run(['build', '-t', 'sbuild-env-0f6a1c2e:aaaaaaaaaaaa', '-'], 'FROM alpine:3.20\n');
  docker.onApp = async (ctx) => {
    await ctx.stopped;
    return 0;
  };
  const args = ['run', '--name', 'sbuild-app-0123456789ab', '--workdir', '/app', '--entrypoint', '/.sbuild/sbuild-guard', 'image', '--', 'x'];
  const app = docker.spawn(args, 'MODE=test\n');
  app.stdin.write(Buffer.from([0xff, 0x0a]));
  app.stdin.end();

  expect(await app.exit).toBe(0);

  expect(docker.given).toEqual({
    arguments: ['build', '-t', 'sbuild-env-0f6a1c2e:aaaaaaaaaaaa', '-', ...args, ''].join('\0'),
    input: 'FROM alpine:3.20\n',
    'env file': 'MODE=test\n',
    'app stdin': '\u00ff\n',
  });
});
