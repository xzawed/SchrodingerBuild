import { expect, test } from 'vitest';
import { sweep } from '../src/cleanup.js';
import type { DockerPort } from '../src/docker.js';

const PROJECT = '0f6a1c2e-1111-4222-8333-444455556666';
const NOW = 1_795_000_000;

interface Volume {
  Name: string;
  Labels: Record<string, string>;
}

const volume = (name: string, kind: string, created: string): Volume => ({
  Name: name,
  Labels: { 'io.sbuild': '1', 'io.sbuild.project': PROJECT, 'io.sbuild.kind': kind, 'io.sbuild.created': created },
});

function fakeDocker(volumes: Volume[], inUse: Set<string>) {
  const calls: string[][] = [];
  const docker: DockerPort = {
    async run(args) {
      calls.push(args);
      if (args[0] === 'volume' && args[1] === 'ls') {
        // Only volumes of this project are listed: the filter does that, not the CLI.
        expect(args).toEqual(['volume', 'ls', '-q', '--filter', 'label=io.sbuild=1', '--filter', `label=io.sbuild.project=${PROJECT}`]);
        return { code: 0, stdout: volumes.map((v) => v.Name).join('\n') + '\n', stderr: '' };
      }
      if (args[0] === 'volume' && args[1] === 'inspect') {
        return { code: 0, stdout: JSON.stringify(volumes.filter((v) => args.includes(v.Name))), stderr: '' };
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
  return { docker, calls };
}

test("sweep removes only this project's unused build and run volumes older than 600 s and never touches cache volumes or containers", async () => {
  const { docker, calls } = fakeDocker(
    [
      volume('sbuild-build-aaaaaaaaaaaa', 'build', String(NOW - 601)),
      volume('sbuild-run-bbbbbbbbbbbb', 'run', String(NOW - 3600)),
      volume('sbuild-build-cccccccccccc', 'build', String(NOW - 599)),
      volume('sbuild-cache-0f6a1c2e-dddddddddddd', 'cache', String(NOW - 99_999)),
      // A build-shaped name is not enough: the kind label decides.
      volume('sbuild-build-111111111111', 'cache', String(NOW - 99_999)),
      volume('sbuild-build-eeeeeeeeeeee', 'build', String(NOW - 3600)),
      // An empty or odd creation time is not "old".
      volume('sbuild-run-ffffffffffff', 'run', ''),
      volume('sbuild-run-222222222222', 'run', '1e3'),
      // A newline in a label value cannot make up another record: labels come as JSON.
      volume('sbuild-run-333333333333', 'run\nsbuild-build-444444444444\trun', '1'),
    ],
    new Set(['sbuild-build-eeeeeeeeeeee']),
  );

  expect(await sweep(docker, PROJECT, NOW)).toEqual({ removed: 2 });

  const removed = calls.filter((a) => a[0] === 'volume' && a[1] === 'rm').map((a) => a.at(-1));
  expect(removed).toEqual(['sbuild-build-aaaaaaaaaaaa', 'sbuild-run-bbbbbbbbbbbb']);
  // No container is stopped, killed or removed, and a cache volume is never asked about.
  expect(calls.some((a) => ['stop', 'kill', 'rm', 'container'].includes(a[0]!))).toBe(false);
  expect(calls.some((a) => a[0] === 'ps' && a.join(' ').includes('sbuild-cache-'))).toBe(false);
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
