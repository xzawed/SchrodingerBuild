import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { expect, test, vi } from 'vitest';
import { assertBindSource, BindSourceError, createDockerPort, DockerUnavailableError } from '../src/docker.js';
import { useTempDirs, win32 } from './helper-fixtures.js';

const tempDir = useTempDirs();

// node stands in for the docker binary, so the port is tested without docker.
const port = createDockerPort(process.execPath);

test('run captures stdout and stderr apart, passes its input and returns the exit code', async () => {
  expect(await port.run(['-e', 'process.stdin.pipe(process.stdout)'], 'hello')).toEqual({ code: 0, stdout: 'hello', stderr: '' });
  expect(await port.run(['-e', 'process.stderr.write("e".repeat(1e6)); process.stdout.write("kept"); process.exit(3)'])).toMatchObject({
    code: 3,
    stdout: 'kept',
  });
});

test('run with a screen shows both streams as they arrive and still captures them', async () => {
  const screen = new PassThrough();
  let shown = '';
  screen.on('data', (d: Buffer) => (shown += d.toString()));
  // The child writes, then waits until the test creates `go`, so the output is seen before the exit.
  const go = join(await tempDir(), 'go');
  const script = 'const f = process.argv[1]; process.stdout.write("out\\n"); process.stderr.write("err\\n"); setInterval(() => require("fs").existsSync(f) && process.exit(0), 20); setTimeout(() => process.exit(1), 10000);';
  let done = false;
  const result = port.run(['-e', script, go], undefined, screen).finally(() => (done = true));

  await vi.waitFor(() => expect(shown).toContain('err\n'));
  expect(shown).toContain('out\n');
  expect(done).toBe(false);
  await writeFile(go, '');

  expect(await result).toMatchObject({ code: 0, stdout: 'out\n', stderr: 'err\n' });
});

test.skipIf(win32)('a process killed by a signal exits 128 plus the signal number', async () => {
  expect((await port.run(['-e', 'process.kill(process.pid, "SIGTERM")'])).code).toBe(143);
  expect((await port.run(['-e', 'process.kill(process.pid, "SIGKILL")'])).code).toBe(137);
});

test('spawn pipes stdin and stdout and resolves the exit code', async () => {
  const p = port.spawn(['-e', 'process.stdin.on("data", (d) => process.stdout.write(d)); process.stdin.on("end", () => process.exit(5))']);
  let out = '';
  p.stdout.on('data', (d: Buffer) => (out += d.toString()));
  p.stdin.end('ping\n');

  expect(await p.exit).toBe(5);
  expect(out).toBe('ping\n');
});

// docker opens /dev/fd/3 itself, so the descriptor must be a file it can open again: a pipe of Node's is a socket, which it cannot.
test.skipIf(win32)('spawn hands an env file to the client as descriptor 3, and nowhere else', async () => {
  const script = 'const { readFileSync, readdirSync } = require("fs"); process.stdout.write(JSON.stringify([readFileSync("/dev/fd/3", "utf8"), process.argv, process.env]))';
  const read = async (envFile?: string) => {
    const p = port.spawn(['-e', script], envFile);
    let out = '';
    p.stdout.on('data', (d: Buffer) => (out += d.toString()));
    p.stdin.end();
    return { code: await p.exit, out };
  };

  const { code, out } = await read('DB_PASSWORD=canary\n');

  expect(code).toBe(0);
  const [text, ...rest] = JSON.parse(out) as [string, string[], Record<string, string>];
  expect(text).toBe('DB_PASSWORD=canary\n');
  expect(JSON.stringify(rest)).not.toContain('canary');
});

test('a missing docker binary is DockerUnavailableError, not an exit code', async () => {
  const missing = createDockerPort('sbuild-no-such-docker-binary');
  await expect(missing.run(['version'])).rejects.toBeInstanceOf(DockerUnavailableError);
  await expect(missing.spawn(['version']).exit).rejects.toBeInstanceOf(DockerUnavailableError);
  if (!win32) await expect(missing.spawn(['version'], 'A=1\n').exit).rejects.toBeInstanceOf(DockerUnavailableError);
});

test('assertBindSource rejects a missing path and a wrong kind', async () => {
  const root = await tempDir();
  const dir = join(root, 'out');
  const file = join(root, 'guard');
  await mkdir(dir);
  await writeFile(file, 'binary');

  await expect(assertBindSource(dir, 'dir')).resolves.toBeUndefined();
  await expect(assertBindSource(file, 'file')).resolves.toBeUndefined();

  // Docker Desktop would create an empty folder for the missing one and bind it (spike S4).
  for (const [path, kind, code] of [
    [join(root, 'missing'), 'dir', 'MISSING'],
    [join(root, 'missing'), 'file', 'MISSING'],
    [file, 'dir', 'WRONG_KIND'],
    [dir, 'file', 'WRONG_KIND'],
  ] as const) {
    const err = await assertBindSource(path, kind).catch((e: unknown) => e);
    expect(err, `${path} ${kind}`).toBeInstanceOf(BindSourceError);
    expect(err).toMatchObject({ code });
  }
});
