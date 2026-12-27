import { EventEmitter } from 'node:events';
import * as cp from 'node:child_process';
import { afterEach, expect, test, vi } from 'vitest';
import { buildDevImage } from '../src/docker.js';

// `docker build` of a built-in image: the caller gets step numbers and one fixed line, never Docker's text, which names
// folders of this host (the extension's resources are under the user profile).
vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return { ...actual, spawn: vi.fn() };
});
vi.mock('@sbuild/host-tools', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@sbuild/host-tools')>()),
  programPath: () => '/found/docker',
}));

const IMAGES = 'C:\\Users\\홍 길동\\.cursor\\extensions\\sbuild\\resources\\images';
const KEPT = 'Docker keeps the output of its last builds: docker buildx history logs';

afterEach(() => {
  vi.mocked(cp.spawn).mockReset();
});

/** Runs the build with a docker that writes `chunks` to stderr and exits with `code`. */
async function build(code: number, chunks: string[]): Promise<{ result: unknown; steps: string[] }> {
  vi.mocked(cp.spawn).mockImplementation((() => {
    const output = () => Object.assign(new EventEmitter(), { setEncoding: () => {} });
    const child = Object.assign(new EventEmitter(), { stdout: output(), stderr: output() });
    setImmediate(() => {
      for (const chunk of chunks) child.stderr.emit('data', chunk);
      child.emit('close', code, null);
    });
    return child;
  }) as never);
  const steps: string[] = [];
  const result = await buildDevImage('sbuild-dev-go:0.0.1', IMAGES, 'go', (step) => steps.push(step), new AbortController().signal);
  return { result, steps };
}

test('the progress of a build is its step numbers, each once', async () => {
  const { result, steps } = await build(0, [
    '#0 building with "desktop-linux" instance using docker driver\n\n#1 [internal] load build definition from Dockerfile\n#5 [1/3] FROM docker.io/x@sha',
    // A line cut between two chunks, and a header repeated after another step's output.
    '256:1\n#5 DONE 0.1s\n\n#6 [2/',
    '3] RUN apt-get update\n#6 0.540 C:\\Users\\홍 길동\\x\n#7 [stage-1 3/3] COPY a b\n#6 [2/3] RUN apt-get update\n#6 DONE 1.0s\n',
  ]);
  expect(steps).toEqual(['1/3', '2/3', '3/3']);
  expect(result).toEqual({ ok: true });
  // With ten steps or more Docker pads the number.
  expect((await build(0, ['#6 [ 2/10] RUN x\n#7 [stage-1  3/10] RUN y\n'])).steps).toEqual(['2/10', '3/10']);
});

test('a build has no time limit', async () => {
  vi.useFakeTimers();
  try {
    const output = () => Object.assign(new EventEmitter(), { setEncoding: () => {} });
    const child = Object.assign(new EventEmitter(), { pid: undefined, exitCode: null, signalCode: null, kill: vi.fn(), stdout: output(), stderr: output() });
    vi.mocked(cp.spawn).mockReturnValue(child as never);
    let result: unknown;
    void buildDevImage('sbuild-dev-go:0.0.1', IMAGES, 'go', () => {}, new AbortController().signal).then((r) => (result = r));
    await vi.advanceTimersByTimeAsync(24 * 3_600_000);
    expect(result).toBeUndefined();
    expect(child.kill).not.toHaveBeenCalled();
    expect(vi.mocked(cp.spawn)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(cp.spawn).mock.calls[0]![2]).not.toHaveProperty('timeout');
    child.emit('close', 0, null);
    await vi.advanceTimersByTimeAsync(0);
    expect(result).toEqual({ ok: true });
  } finally {
    vi.useRealTimers();
  }
});

test('a long output does not hide why a build failed', async () => {
  const long = `#6 [2/3] RUN x\n${'#6 0.540 more\n'.repeat(200_000)}`;
  expect((await build(1, [long, '------\n > [2/3] RUN x:\n0.540 No space left on device\n------\nERROR: failed to solve\n'])).result).toEqual({
    ok: false,
    log: `docker build exited 1 at step 2/3: no space left for Docker. ${KEPT}`,
  });
});

test('a failed build is logged with its step and a fixed reason', async () => {
  const failed = (line: string) =>
    `#6 [2/3] RUN x\n#6 0.540 ${line}\n#6 ERROR: process "/bin/sh -c x" did not complete successfully: exit code: 100\n------\n > [2/3] RUN x:\n0.540 ${line}\n------\nERROR: failed to build: failed to solve: process "/bin/sh -c x" did not complete successfully: exit code: 100\n`;
  const log = async (stderr: string) => (await build(1, [stderr])).result;
  expect(await log(failed('E: You have an error at C:\\Users\\홍 길동\\x'))).toEqual({ ok: false, log: `docker build exited 1 at step 2/3. ${KEPT}` });
  expect(await log(failed('tar: x: Cannot write: No space left on device'))).toEqual({
    ok: false,
    log: `docker build exited 1 at step 2/3: no space left for Docker. ${KEPT}`,
  });
  expect(await log(failed("W: Failed to fetch http://deb.debian.org/x  Temporary failure resolving 'deb.debian.org'"))).toEqual({
    ok: false,
    log: `docker build exited 1 at step 2/3: a download failed (network or proxy). ${KEPT}`,
  });
});

test('the reason comes from the step that failed, not from an earlier one that got over its trouble', async () => {
  const log = async (stderr: string) => (await build(1, [stderr])).result;
  const earlier = '#5 [2/3] RUN y\n#5 0.540 Connection timed out, retrying\n#5 DONE 9.0s\n';
  const last = (line: string) => `#6 [3/3] RUN x\n#6 0.540 ${line}\n------\n > [3/3] RUN x:\n0.540 ${line}\n------\nERROR: failed to solve\n`;
  expect(await log(earlier + last('ln: failed to create symbolic link'))).toEqual({ ok: false, log: `docker build exited 1 at step 3/3. ${KEPT}` });
  // An output that quotes a separator line itself does not hide the real one.
  expect(await log(earlier + last('------\n > [1/3] fake'))).toEqual({ ok: false, log: `docker build exited 1 at step 3/3. ${KEPT}` });
  for (const line of ['proxyconnect tcp: dial tcp 10.0.0.1:3128: connect: connection refused', 'tls: failed to verify certificate: x509: certificate signed by unknown authority', 'toomanyrequests: You have reached your pull rate limit']) {
    expect(await log(earlier + last(line)), line).toEqual({ ok: false, log: `docker build exited 1 at step 3/3: a download failed (network or proxy). ${KEPT}` });
  }
});

test('a build that fails before its first step names no folder, and points at the record only when there is one', async () => {
  const log = async (stderr: string) => (await build(1, [stderr])).result;
  expect(await log(`ERROR: failed to build: unable to prepare context: path "${IMAGES.replaceAll('\\', '\\\\')}" not found\n`)).toEqual({
    ok: false,
    log: 'docker build exited 1',
  });
  expect(await log('ERROR: failed to connect to the docker API at npipe:////./pipe/x; check if the daemon is running\n')).toEqual({
    ok: false,
    log: 'docker build exited 1: Docker is not reachable',
  });
  expect(
    await log('#2 [internal] load metadata for x\n#2 ERROR: failed to do request\n------\n > [internal] load metadata for x:\n------\nERROR: failed to resolve source metadata for x\n'),
  ).toEqual({ ok: false, log: `docker build exited 1: a download failed (network or proxy). ${KEPT}` });
});
