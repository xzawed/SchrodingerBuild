import { execFile } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { chmod, copyFile, readdir, readFile, rm, stat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { afterAll, describe, expect, test, vi } from 'vitest';
import { buildCommand, EXIT, type CommandDeps } from '../src/build-command.js';
import { helperRunArgs, SECCOMP_FILE, tmpfsVolumeCreateArgs } from '../src/docker-args.js';
import { systemDocker, type DockerPort } from '../src/docker.js';
import { encodeFrame } from '../src/helper/frame.js';
import { ensureHelperImage, guardBinary } from '../src/images.js';
import { runCommand } from '../src/run-command.js';
import { reportsDirName, testCommand } from '../src/test-command.js';
import { GUARD_DEADLINE_S, GUARD_PING_MS, SESSION_CHECK_MS } from '../src/timing.js';
import { answers } from './command-fixtures.js';
import { FakeSbuildServer } from './fake-sbuild-server.js';
import { newKeys, useTempDirs, writeCipherTree, type Keys } from './helper-fixtures.js';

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
  // The shebang; on Windows npm's shim makes the same command line from it.
  test.skipIf(process.platform === 'win32')('Node leaves --env-file to the CLI', async () => {
    const dir = await tempDir();
    const missing = join(dir, 'missing.env');
    // npm gives the installed file its execute bit; the build does not.
    const bin = join(dir, 'sbuild.mjs');
    await copyFile(join(dist, 'sbuild.mjs'), bin);
    await chmod(bin, 0o755);
    const err: unknown = await run(bin, ['run', 'app.sbx', '--env-file', missing]).catch((e: unknown) => e);
    expect(err).toMatchObject({ code: EXIT.USAGE, stderr: `sbuild: 환경 변수 파일을 읽지 못했습니다: ${missing}\n` });
  });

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
        hostOwner: () => (process.getuid === undefined ? undefined : { uid: process.getuid(), gid: process.getgid!() }),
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

// M12 Task 7: `sbuild test` against the runner's docker. The env image is the build test's alpine one.
const TEST_CONFIG = (command: string) => `targets:
  app:
    build:
      dockerfile: build.Dockerfile
      command: ["true"]
      artifacts: [out]
      network: false
    run:
      dockerfile: run.Dockerfile
      command: ["true"]
    test:
      command: [sh, -c, ${JSON.stringify(command)}]
      reports: [out/r.xml]
`;

/** The runner's uid and gid: the reports must be theirs, or the runner cannot read or remove them. */
const runner = () => ({ uid: process.getuid!(), gid: process.getgid!() });

async function testProject(
  command: string,
  config = TEST_CONFIG(command),
): Promise<{ clone: string; keys: Keys; server: FakeSbuildServer; deps: () => CommandDeps; err: () => string }> {
  const keys = newKeys([1]);
  const clone = await tempDir();
  await run('git', ['-C', clone, 'init', '-q']);
  await run('git', ['-C', clone, 'config', '--local', 'sbuild.server', 'https://sbuild.example.test']);
  await run('git', ['-C', clone, 'config', '--local', 'sbuild.projectId', projectId]);
  await writeCipherTree(
    clone,
    keys,
    { 'schrodinger.yml': config, 'build.Dockerfile': 'FROM alpine:3.20\n', 'run.Dockerfile': 'FROM alpine:3.20\n', 'marker.txt': `${marker}\n` },
    { version: 1, projectId },
  );
  const server = new FakeSbuildServer(projectId, keys, 1);
  const guard = await guardBinary(join(dist, 'guard'), await docker('info', '--format', '{{.Architecture}}'));
  let err = '';
  const stderr = new PassThrough();
  stderr.on('data', (d: Buffer) => (err += d.toString()));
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
    stdout: new PassThrough(),
    stderr,
    guardMount: async () => ({ kind: 'bind', source: guard }),
    helperImage: async () => (helperTag = await ensureHelperImage(systemDocker, join(dist, 'helper'), '0.0.0-test')),
    seccompProfile: () => join(dist, SECCOMP_FILE),
    hostOwner: runner,
  });
  return { clone, keys, server, deps, err: () => err };
}

async function expectRunnerOwned(path: string, mode: number): Promise<void> {
  const st = await stat(path);
  expect({ uid: st.uid, gid: st.gid, mode: st.mode & 0o777 }).toEqual({ ...runner(), mode });
}

async function expectNothingLeft(): Promise<void> {
  expect(await docker('ps', '-a', '-q', '--filter', `label=io.sbuild.project=${projectId}`)).toBe('');
  expect(await docker('volume', 'ls', '-q', '--filter', `label=io.sbuild.project=${projectId}`)).toBe('');
}

/** The helper's JSON events, line by line, from a spawned helper's stdout. */
function helperEvents(stdout: NodeJS.ReadableStream): (name: string) => Promise<Record<string, unknown>> {
  const events: Record<string, unknown>[] = [];
  let wake: (() => void) | undefined;
  let text = '';
  stdout.on('data', (d: Buffer) => {
    text += d.toString();
    for (let i = text.indexOf('\n'); i >= 0; i = text.indexOf('\n')) {
      events.push(JSON.parse(text.slice(0, i)) as Record<string, unknown>);
      text = text.slice(i + 1);
    }
    wake?.();
  });
  return async (name) => {
    for (;;) {
      const i = events.findIndex((e) => e.event === name || e.event === 'error');
      if (i >= 0) {
        const [e] = events.splice(i, 1);
        if (e!.event === 'error') throw new Error(`helper error ${String(e!.code)}`);
        return e!;
      }
      await new Promise<void>((r) => (wake = r));
    }
  };
}

// M14 Task 8: a run with a deploy credential, against the runner's docker.
const CREDENTIAL_CONFIG = `targets:
  app:
    build:
      dockerfile: build.Dockerfile
      command: [sh, -c, "mkdir -p out && cp marker.txt out/x.txt"]
      artifacts: [out]
      network: false
    run:
      dockerfile: run.Dockerfile
      command: [sh, -c, "cat /app/out/x.txt && sleep 600"]
`;

describe.skipIf(!enabled)('sbuild run with a deploy credential on docker', () => {
  test(
    'a credential run stops and leaves nothing after the credential is revoked',
    async () => {
      const p = await testProject('', CREDENTIAL_CONFIG);
      const outDir = join(await tempDir(), 'out');
      expect(await buildCommand({ cwd: p.clone, outDir, rebuildEnv: false }, p.deps())).toBe(EXIT.OK);
      const [bundle] = await readdir(outDir);
      const secret = `sbdc_${randomBytes(32).toString('base64url')}`;
      p.server.credential = { secret, projectId, expiresAt: Date.now() + 90 * 86_400_000, state: 'live' };

      // What docker itself knows about each container while it runs, the helper included.
      const inspected: Promise<{ kind: string; text: string }>[] = [];
      const inspect = async (name: string) => {
        const text = await vi.waitFor(() => docker('inspect', name), { timeout: 60_000, interval: 200 });
        return { kind: name.replace(/^sbuild-/, '').replace(/-[0-9a-f]{12}$/, ''), text };
      };
      const watched: DockerPort = {
        run: (...args) => systemDocker.run(...args),
        spawn: (args) => {
          const child = systemDocker.spawn(args);
          const seen = inspect(args[args.indexOf('--name') + 1]!);
          seen.catch(() => undefined);
          inspected.push(seen);
          return child;
        },
      };
      let out = '';
      const stdout = new PassThrough();
      stdout.on('data', (d: Buffer) => (out += d.toString()));
      const deps = p.deps();
      const real = deps.clock;
      const started = Date.now();
      const running = runCommand(
        {
          bundlePath: join(outDir, bundle!),
          cwd: p.clone,
          publish: [],
          env: {},
          networks: [],
          dataVolumes: [],
          args: [],
          rebuildEnv: false,
          credential: { kind: 'stdin' },
        },
        {
          ...deps,
          docker: watched,
          stdout,
          prompter: { line: () => Promise.reject(new Error('a login question')), secret: async () => secret, close: () => undefined },
          // Only the status check comes sooner. The guard's pings and deadline stay as they are.
          clock: { now: () => real.now(), setTimeout: (fn, ms) => real.setTimeout(fn, ms === SESSION_CHECK_MS ? 1_000 : ms) },
        },
      );
      await vi.waitFor(() => expect(out).toContain(marker), { timeout: 120_000 });
      const seen = await Promise.all(inspected);
      expect(seen.map((s) => s.kind).sort()).toEqual(['app', 'helper']);
      for (const s of seen) {
        expect(s.text, s.kind).toContain(projectId);
        expect(s.text, s.kind).not.toContain(secret);
      }

      p.server.credential.state = 'revoked';

      expect(await running).toBe(3);
      // Long before the app's own end, so the revocation is what stopped it.
      expect(Date.now() - started).toBeLessThan(300_000);
      expect(p.err()).toContain('(폐기)');
      expect(p.err()).not.toContain(secret);
      await expectNothingLeft();
    },
    600_000,
  );
});

describe.skipIf(!enabled)('sbuild test on docker', () => {
  test(
    'sbuild test exports a report the runner owns as 0700 and 0600, and the runner can remove it',
    async () => {
      const p = await testProject('mkdir -p out && echo report > out/r.xml');
      const outDir = join(await tempDir(), 'reports');

      expect(await testCommand({ cwd: p.clone, outDir, rebuildEnv: false }, p.deps())).toBe(EXIT.OK);

      const names = await readdir(outDir);
      expect(names).toHaveLength(1);
      expect(names[0]).toMatch(/^\d{8}T\d{6}Z-[0-9a-f]{8}\.reports$/);
      const folder = join(outDir, names[0]!);
      await expectRunnerOwned(folder, 0o700);
      await expectRunnerOwned(join(folder, 'out'), 0o700);
      await expectRunnerOwned(join(folder, 'out', 'r.xml'), 0o600);
      expect(await readFile(join(folder, 'out', 'r.xml'), 'utf8')).toBe('report\n');
      await rm(folder, { recursive: true });
      expect(await readdir(outDir)).toEqual([]);
      await expectNothingLeft();
    },
    600_000,
  );

  test(
    'a partial folder left after exported belongs to the runner and the runner can remove it',
    async () => {
      const p = await testProject('true');
      const outDir = await tempDir();
      const ids = { job: randomBytes(6).toString('hex'), projectId, createdAtSec: Math.floor(Date.now() / 1000) };
      const volume = `sbuild-build-${ids.job}`;
      const image = await p.deps().helperImage();
      await docker(...tmpfsVolumeCreateArgs(volume, ids, 'build', 64 * 1024 * 1024));
      try {
        const helper = systemDocker.spawn(
          helperRunArgs({ ids, mode: 'test', image, volume, cipherDir: p.clone, reportsDir: outDir, seccompProfile: join(dist, SECCOMP_FILE) }),
        );
        const next = helperEvents(helper.stdout);
        const deks = [...p.keys.deks].map(([version, key]) => ({ version, key: Buffer.from(key) }));
        const frame = encodeFrame({
          mode: 'test',
          projectId,
          pingDeadlineSec: GUARD_DEADLINE_S,
          deks,
          nameKey: Buffer.from(p.keys.nameKey),
          test: { dir: '', reports: ['out/r.xml'] },
          owner: runner(),
        });
        helper.stdin.write(frame);
        // The helper ends itself when the pings stop, as the CLI's do every GUARD_PING_MS.
        const name = reportsDirName(Date.now());
        const pings = setInterval(() => helper.stdin.write('ping\n'), GUARD_PING_MS);
        try {
          await next('ready');
          // What the test container would have written, through the same volume.
          await docker('run', '--rm', '--label', `io.sbuild.project=${projectId}`, '--mount', `type=volume,source=${volume},target=/work`, 'alpine:3.20', 'sh', '-c', 'mkdir -p /work/src/out && echo partial > /work/src/out/r.xml');
          helper.stdin.write(`export strict ${name}\n`);
          expect(await next('exported')).toMatchObject({ files: 1 });
        } finally {
          clearInterval(pings);
        }
        // The CLI dies here: nothing renames the folder.
        helper.stdin.end();
        await helper.exit;

        const partial = join(outDir, `${name}.reports.partial`);
        await expectRunnerOwned(partial, 0o700);
        await expectRunnerOwned(join(partial, 'out', 'r.xml'), 0o600);
        await rm(partial, { recursive: true });
        expect(await readdir(outDir)).toEqual([]);
      } finally {
        await docker('volume', 'rm', '-f', volume).catch(() => undefined);
      }
      await expectNothingLeft();
    },
    600_000,
  );

  test(
    'sbuild test refuses a symlinked report and a copy of a source file',
    async () => {
      for (const [command, wording] of [
        ['mkdir -p out && ln -s /etc/passwd out/r.xml', '리포트가 심볼릭 링크나 특수 파일이거나 시험 폴더가 링크입니다: reports[0]'],
        ['mkdir -p out && cp marker.txt out/r.xml', '리포트가 소스 파일과 내용이 같습니다: reports[0]'],
      ] as const) {
        const p = await testProject(command);
        const outDir = join(await tempDir(), 'reports');

        expect(await testCommand({ cwd: p.clone, outDir, rebuildEnv: false }, p.deps()), command).toBe(EXIT.FAILED);

        expect(await readdir(outDir), command).toEqual([]);
        expect(p.err(), command).toContain(wording);
        expect(p.err(), command).toContain('리포트를 꺼내지 못했습니다');
        expect(p.err(), command).not.toContain(marker);
      }
      await expectNothingLeft();
    },
    600_000,
  );
});
