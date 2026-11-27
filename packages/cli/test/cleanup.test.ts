import { expect, test } from 'vitest';
import { sweep } from '../src/cleanup.js';
import type { DockerPort } from '../src/docker.js';

const PROJECT = '0f6a1c2e-1111-4222-8333-444455556666';
const NOW = 1_795_000_000;

test("sweep removes only this project's unused build and run volumes older than 600 s and never touches cache volumes or containers", async () => {
  const listed = [
    ['sbuild-build-aaaaaaaaaaaa', 'build', NOW - 601],
    ['sbuild-run-bbbbbbbbbbbb', 'run', NOW - 3600],
    ['sbuild-build-cccccccccccc', 'build', NOW - 599],
    ['sbuild-cache-0f6a1c2e-dddddddddddd', 'cache', NOW - 99_999],
    ['sbuild-build-eeeeeeeeeeee', 'build', NOW - 3600],
    ['sbuild-run-ffffffffffff', 'run', 'not-a-number'],
  ];
  const inUse = new Set(['sbuild-build-eeeeeeeeeeee']);
  const calls: string[][] = [];
  const docker: DockerPort = {
    async run(args) {
      calls.push(args);
      if (args[0] === 'volume' && args[1] === 'ls') {
        // Only volumes of this project are listed: the filter does that, not the CLI.
        expect(args).toContain(`label=io.sbuild.project=${PROJECT}`);
        expect(args).toContain('label=io.sbuild=1');
        return { code: 0, stdout: listed.map((l) => l.join('\t')).join('\n') + '\n', stderr: '' };
      }
      if (args[0] === 'ps') {
        const name = args[args.indexOf('--filter') + 1]!.replace('volume=', '');
        return { code: 0, stdout: inUse.has(name) ? '0123456789ab\n' : '', stderr: '' };
      }
      if (args[0] === 'volume' && args[1] === 'rm') return { code: 0, stdout: '', stderr: '' };
      throw new Error(`unexpected ${args.join(' ')}`);
    },
    spawn() {
      throw new Error('sweep spawns nothing');
    },
  };

  expect(await sweep(docker, PROJECT, NOW)).toEqual({ removed: 2 });

  const removed = calls.filter((a) => a[0] === 'volume' && a[1] === 'rm').map((a) => a.at(-1));
  expect(removed).toEqual(['sbuild-build-aaaaaaaaaaaa', 'sbuild-run-bbbbbbbbbbbb']);
  // Containers are never removed, and a cache volume is never even looked at.
  expect(calls.some((a) => (a[0] === 'rm' || a[0] === 'container') && a.includes('rm'))).toBe(false);
  expect(calls.some((a) => a.join(' ').includes('sbuild-cache-'))).toBe(false);
});

test('sweep gives up quietly when docker cannot list volumes', async () => {
  const docker: DockerPort = {
    async run() {
      return { code: 1, stdout: '', stderr: 'Cannot connect to the Docker daemon' };
    },
    spawn() {
      throw new Error('no');
    },
  };

  expect(await sweep(docker, PROJECT, NOW)).toEqual({ removed: 0 });
});
