import { PassThrough } from 'node:stream';
import { expect, test } from 'vitest';
import { Job, watchOutput, type CommandDeps } from '../src/job.js';

test('watchOutput keeps a stdout or stderr error from throwing and remembers it', () => {
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const failed = watchOutput([stdout, stderr]);
  expect(failed()).toBe(false);

  // Without a listener, emitting 'error' throws: that is the crash on an unhandled EPIPE.
  expect(() => stderr.emit('error', Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }))).not.toThrow();

  expect(failed()).toBe(true);
});

const PROJECT = '0f6a1c2e-1111-4222-8333-444455556666';

/** A job whose helper stdout the test writes itself, chunk by chunk. */
function jobWithHelperStdout() {
  const stdout = new PassThrough();
  const deps = {
    clock: { now: () => 0, setTimeout: () => () => undefined },
    interrupts: { on: () => undefined },
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    docker: {
      run: async () => ({ code: 0, stdout: '', stderr: '' }),
      spawn: () => ({ stdin: new PassThrough(), stdout, exit: new Promise<number>(() => {}) }),
    },
  } as unknown as CommandDeps;
  const job = new Job(deps, PROJECT);
  job.spawn('helper', []);
  return { job, stdout };
}

test('a helper event split inside a multi-byte character arrives intact', async () => {
  const { job, stdout } = jobWithHelperStdout();
  // The unseal `ready` event carries the run section (env, command, Dockerfile) as text.
  const line = Buffer.from(`${JSON.stringify({ event: 'ready', run: { env: { GREETING: '안녕' } } })}\n`, 'utf8');
  const cut = line.indexOf(Buffer.from('안', 'utf8')) + 1;
  stdout.write(line.subarray(0, cut));
  stdout.write(line.subarray(cut));

  const event = await job.helperEvent('ready');

  expect((event.run as { env: Record<string, string> }).env.GREETING).toBe('안녕');
});
