import { expect, test } from 'vitest';
import { FIXED_EXEC_ENV, FIXED_PATH } from '../src/container.js';
import { containerLogsArgs, execArgsArgs, execScriptArgs, livenessExecArgs } from '../src/docker.js';

// sbuild's own commands in a container (the cleanup, liveness, settings and install scripts) run with a fixed PATH
// and empty loader variables, so an image's ENV PATH or LD_* cannot change what they run (M13 design 5.6, G2, A7).

test('exec scripts run /bin/sh with the fixed environment', () => {
  expect(execScriptArgs('c1', 'echo')).toEqual(['exec', '-i', ...FIXED_EXEC_ENV, 'c1', '/bin/sh', '-c', 'echo']);
});

test('exec args get the fixed environment', () => {
  expect(execArgsArgs('c1', ['timeout', '5', 'x'])).toEqual(['exec', ...FIXED_EXEC_ENV, 'c1', 'timeout', '5', 'x']);
  const liveness = livenessExecArgs('c1');
  expect(liveness.slice(0, FIXED_EXEC_ENV.length + 2)).toEqual(['exec', ...FIXED_EXEC_ENV, 'c1']);
  expect(liveness.slice(FIXED_EXEC_ENV.length + 2, FIXED_EXEC_ENV.length + 4)).toEqual(['/bin/sh', '-c']);
});

test('the fixed environment clears the loader', () => {
  expect(FIXED_PATH).toBe('/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin');
  const pairs: string[] = [];
  for (let i = 0; i < FIXED_EXEC_ENV.length; i += 2) {
    expect(FIXED_EXEC_ENV[i]).toBe('-e');
    pairs.push(FIXED_EXEC_ENV[i + 1]!);
  }
  expect(pairs).toEqual([`PATH=${FIXED_PATH}`, 'LD_PRELOAD=', 'LD_LIBRARY_PATH=', 'LD_AUDIT=', 'GCONV_PATH=']);
});

test('a container name that reads as an option is refused', () => {
  expect(() => execScriptArgs('-e', 'echo')).toThrow(TypeError);
  expect(() => execArgsArgs('--privileged', ['true'])).toThrow(TypeError);
  expect(() => livenessExecArgs('')).toThrow(TypeError);
});

// Agent host block design 4: the watch's lines with their times, from the last one read on.
test('container logs are read with times, all of them or since a time docker gave', () => {
  const since = '2026-12-27T01:02:03.123456789Z';
  expect(containerLogsArgs('c1')).toEqual(['logs', '-t', 'c1']);
  expect(containerLogsArgs('c1', since)).toEqual(['logs', '-t', '--since', since, 'c1']);
  expect(() => containerLogsArgs('--follow')).toThrow(TypeError);
  for (const bad of ['', '5m', '-1', `${since} `]) expect(() => containerLogsArgs('c1', bad)).toThrow(TypeError);
});

// images/test-images.mjs (item 12) cannot import TypeScript and runs copies of these values in a container.
test("the image test's copies are the extension's values", async () => {
  const { HOST_FORWARD_CLEANUP_SCRIPT } = await import('../src/container.js');
  const { LIVENESS_SCRIPT } = await import('../src/docker.js');
  const copies = await import('../../../images/exec-env.mjs');
  expect(copies.FIXED_PATH).toBe(FIXED_PATH);
  expect(copies.FIXED_EXEC_ENV).toEqual(FIXED_EXEC_ENV);
  expect(copies.LIVENESS_SCRIPT).toBe(LIVENESS_SCRIPT);
  expect(copies.HOST_FORWARD_CLEANUP_SCRIPT).toBe(HOST_FORWARD_CLEANUP_SCRIPT);
  const { PROBE_SCRIPT } = await import('../src/target-image.js');
  expect(copies.PROBE_SCRIPT).toBe(PROBE_SCRIPT);
});
