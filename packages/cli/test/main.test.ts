import { expect, test, vi } from 'vitest';
import { buildCommand, type CommandDeps } from '../src/build-command.js';
import { systemDocker } from '../src/docker.js';
import { ensureHelperImage } from '../src/images.js';

vi.mock('../src/build-command.js', async (original) => ({ ...(await original<object>()), buildCommand: vi.fn(async () => 0) }));
vi.mock('../src/images.js', async (original) => ({ ...(await original<object>()), ensureHelperImage: vi.fn(async () => 'tag') }));

test("the real helperImage hands the job's signal to the image build", async () => {
  // main.ts runs the command line as it is imported and exits after it, twice: the second time 2 s later. So nothing
  // is put back here; this file has one test and a worker of its own.
  process.argv = ['node', 'sbuild', 'build'];
  vi.stubGlobal('__SBUILD_VERSION__', '0.0.0-test');
  const exited = new Promise<unknown>((r) => vi.spyOn(process, 'exit').mockImplementation(((code: number) => r(code)) as never));
  await import('../src/main.js');
  expect(await exited).toBe(0);

  const deps: CommandDeps = vi.mocked(buildCommand).mock.calls[0]![1];
  const { signal } = new AbortController();
  expect(await deps.helperImage(signal)).toBe('tag');

  expect(ensureHelperImage).toHaveBeenCalledExactlyOnceWith(systemDocker, expect.any(String), '0.0.0-test', process.stderr, signal);
});
