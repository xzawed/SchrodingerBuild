import { execFile } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { afterAll, describe, expect, test } from 'vitest';
import { buildCommand, EXIT, type CommandDeps } from '../src/build-command.js';
import { SECCOMP_FILE } from '../src/docker-args.js';
import { systemDocker } from '../src/docker.js';
import { ensureHelperImage, guardBinary } from '../src/images.js';
import { runCommand } from '../src/run-command.js';
import { answers } from './command-fixtures.js';
import { FakeSbuildServer } from './fake-sbuild-server.js';
import { newKeys, useTempDirs, writeCipherTree } from './helper-fixtures.js';

// Real docker, a fake server. Runs only with SBUILD_DOCKER_TESTS=1, after
// `pnpm --filter @sbuild/cli run build:guard` and `pnpm --filter @sbuild/cli build` (dist/helper, dist/guard,
// dist/seccomp.json).
const enabled = process.env.SBUILD_DOCKER_TESTS === '1';
const run = promisify(execFile);
const tempDir = useTempDirs();
const dist = join(dirname(fileURLToPath(import.meta.url)), '..', 'dist');
const projectId = randomUUID();
const marker = `sbuild-marker-${randomBytes(8).toString('hex')}`;
let helperTag: string | undefined;

const CONFIG = `targets:
  app:
    build:
      dockerfile: build.Dockerfile
      command: [sh, -c, "mkdir -p out && cp marker.txt out/x.txt && grep Max.core /proc/self/limits | sed s/^/build:/ > out/limits.txt && ( (ulimit -c 0) 2>/dev/null && echo build:core:lowered >> out/limits.txt || echo build:core:refused >> out/limits.txt) && printf '#!/bin/sh\\\\ncat /app/out/x.txt /app/out/limits.txt\\\\n(ulimit -c 0) 2>/dev/null && echo app:core:lowered || echo app:core:refused\\\\ngrep Max.core /proc/self/limits\\\\n' > out/run.sh && chmod 755 out/run.sh"]
      artifacts: [out]
      network: false
    run:
      dockerfile: run.Dockerfile
      command: [./out/run.sh]
`;

async function docker(...args: string[]): Promise<string> {
  return (await run('docker', args, { encoding: 'utf8' })).stdout.trim();
}

afterAll(async () => {
  if (!enabled) return;
  // The images this test made: the env images carry the test's project label.
  const images = (await docker('image', 'ls', '-q', '--filter', `label=io.sbuild.project=${projectId}`)).split('\n').filter(Boolean);
  if (images.length > 0) await docker('image', 'rm', '-f', ...images).catch(() => undefined);
  if (helperTag !== undefined) await docker('image', 'rm', helperTag).catch(() => undefined);
});

describe.skipIf(!enabled)('sbuild build and run on docker', () => {
  test(
    'a sealed build runs, the marker never reaches the bundle bytes, and nothing of the project is left',
    async () => {
      const keys = newKeys([1]);
      const clone = await tempDir();
      await run('git', ['-C', clone, 'init', '-q']);
      await run('git', ['-C', clone, 'config', '--local', 'sbuild.server', 'https://sbuild.example.test']);
      await run('git', ['-C', clone, 'config', '--local', 'sbuild.projectId', projectId]);
      await writeCipherTree(
        clone,
        keys,
        { 'schrodinger.yml': CONFIG, 'build.Dockerfile': 'FROM alpine:3.20\n', 'run.Dockerfile': 'FROM alpine:3.20\n', 'marker.txt': `${marker}\n` },
        { version: 1, projectId },
      );
      const server = new FakeSbuildServer(projectId, keys, 1);
      const arch = await docker('info', '--format', '{{.Architecture}}');
      const guard = await guardBinary(join(dist, 'guard'), arch);
      let out = '';
      const stdout = new PassThrough();
      stdout.on('data', (d: Buffer) => (out += d.toString()));
      const deps = (): CommandDeps => ({
        docker: systemDocker,
        client: server.client,
        prompter: answers(),
        clock: {
          now: () => Date.now(),
          setTimeout: (fn, ms) => {
            const t = setTimeout(fn, ms);
            return () => clearTimeout(t);
          },
        },
        interrupts: { on: () => undefined },
        stdout,
        stderr: process.stderr,
        guardMount: async () => ({ kind: 'bind', source: guard }),
        helperImage: async () => (helperTag = await ensureHelperImage(systemDocker, join(dist, 'helper'), '0.0.0-test')),
        // The file esbuild.mjs writes, as main.ts passes it.
        seccompProfile: () => join(dist, SECCOMP_FILE),
      });
      // An output folder in the runner's own (user-owned) workspace: S4's Linux side.
      const outDir = join(await tempDir(), 'out');

      expect(await buildCommand({ cwd: clone, outDir, rebuildEnv: false }, deps())).toBe(EXIT.OK);

      const [bundle] = await readdir(outDir);
      expect(bundle).toMatch(/\.sbx$/);
      const bytes = await readFile(join(outDir, bundle!));
      expect(bytes.includes(Buffer.from(marker))).toBe(false);

      expect(await runCommand({ bundlePath: join(outDir, bundle!), cwd: clone, publish: [], env: {}, networks: [], dataVolumes: [], args: [], rebuildEnv: false }, deps())).toBe(0);

      // The executable bit survived the seal: run.sh ran and printed the marker.
      expect(out).toContain(marker);
      // Build and app containers ran with core size limit 1, so a crash leaves no dump on the host (WSL, M5-B2 e2e).
      expect(out).toMatch(/^build:Max core file size\s+1\s+1\s+bytes\s*$/m);
      expect(out).toMatch(/^Max core file size\s+1\s+1\s+bytes\s*$/m);
      // And nothing in them could lower it to 0 (seccomp plan Task 3; without the profile both print core:lowered).
      // The CLI passes on a container's stdout only, so the build's line comes out through run.sh.
      expect(out).toMatch(/^build:core:refused$/m);
      expect(out).toMatch(/^app:core:refused$/m);
      expect(out).not.toContain('core:lowered');
      expect(await docker('ps', '-a', '-q', '--filter', `label=io.sbuild.project=${projectId}`)).toBe('');
      expect(await docker('volume', 'ls', '-q', '--filter', `label=io.sbuild.project=${projectId}`)).toBe('');
    },
    600_000,
  );
});
