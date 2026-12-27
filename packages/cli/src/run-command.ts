import { constants } from 'node:fs';
import { lstat, open } from 'node:fs/promises';
import { basename, dirname, resolve } from 'node:path';
import { BUNDLE_HEADER_LENGTH, parseBundleHeader } from '@sbuild/crypto';
import { type ServerClient, type SessionMonitor, type SessionStatus } from '@sbuild/edit-client';
import { isCommandArg, isEnvKey, isEnvValue, isMountPath, LIMITS } from '@sbuild/targets';
import { UsageError, type CredentialSource } from './args.js';
import { assertBinds, failure, loginForJob, redeemKeys, reportFailure } from './build-command.js';
import { bundleInfo, bundleLine } from './bundle-info.js';
import { sweep } from './cleanup.js';
import { readCredentialFile, readCredentialStdin } from './credential.js';
import { appEnv, appMountPaths, appRunArgs, DEFAULT_PORT_BIND, helperRunArgs, type GuardMount } from './docker-args.js';
import { encodeFrame, isBundleName, isRunManifest, type RunManifest } from './helper/frame.js';
import { ensureEnvImage } from './images.js';
import { AppNotStarted, EXIT, Job, type CommandDeps } from './job.js';
import { appExited, credentialEnded, filesAndBytes, keyVersionRotated, serverLine, sessionEnded } from './messages.js';
import { findClone } from './repo.js';
import { CredentialAccess, expiryWarner, LoginAccess, type RunAccess } from './run-access.js';
import { credentialAppExit, credentialFailure } from './run-exit.js';
import { monitorSession } from './session.js';
import { GUARD_DEADLINE_S } from './timing.js';

const DOCKER_NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;
const MIB = 1024 * 1024;
/**
 * The size of the tmpfs a bundle is unsealed into; an upper bound, no memory is set aside. tmpfs charges whole pages
 * (4 KiB), and the list of a bundle (MAX_MANIFEST_BYTES) can name fewer than 32,768 files: 34 bytes is its shortest entry.
 */
export const runVolumeBytes = (bundleBytes: number): number => bundleBytes + Math.max(bundleBytes, 128 * MIB);
/** How long to wait for the app container to be running before the helper lets the volume go. */
const APP_START_WAIT_MS = 60_000;

export interface RunParams {
  bundlePath: string;
  cwd: string;
  server?: string;
  publish: { host: number; container: number; bind: string }[];
  /** The values of -e. They win over `fileEnv`, which wins over the bundle's. */
  env: Record<string, string>;
  /** The values of --env-file. */
  fileEnv: Record<string, string>;
  networks: string[];
  dataVolumes: { source: string; target: string }[];
  args: string[];
  rebuildEnv: boolean;
  /** A deploy credential instead of a login (M14). It also decides the exit codes. */
  credential?: CredentialSource;
}

interface RunContext {
  bundlePath: string;
  projectId: string;
  guard: GuardMount;
  helperImage: string;
  seccompProfile: string;
  /** The tmpfs size: the unsealed files must fit. */
  volumeBytes: number;
}

/**
 * The header only: project and key version. The CLI never opens the body (5.7: that would put artifacts in host memory).
 * A link is refused here, before the login, because the helper would refuse it after (unseal.ts).
 */
async function readHeader(path: string): Promise<{ projectId: string; size: number }> {
  const unopened = () => new UsageError('봉인 파일을 열 수 없습니다. 이 계정에 읽기 권한이 있는지 확인하세요');
  const notRegular = () => new UsageError('봉인 파일이 일반 파일이 아닙니다(심볼릭 링크는 원본의 경로로 주세요)');
  const entry = await lstat(path).catch((err: NodeJS.ErrnoException) => {
    throw err.code === 'ENOENT' || err.code === 'ENOTDIR' ? new UsageError('봉인 파일이 없습니다') : unopened();
  });
  if (!entry.isFile()) throw notRegular();
  // It may change after lstat: a link is not followed, and a FIFO does not block. Windows has neither flag.
  const fh = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0)).catch(() => {
    throw unopened();
  });
  try {
    const st = await fh.stat();
    if (!st.isFile()) throw notRegular();
    const head = Buffer.alloc(BUNDLE_HEADER_LENGTH);
    const { bytesRead } = await fh.read(head, 0, head.length, 0);
    if (bytesRead < head.length) throw new UsageError('봉인 파일이 아닙니다');
    try {
      return { projectId: parseBundleHeader(head).projectId, size: st.size };
    } catch {
      throw new UsageError('봉인 파일이 아닙니다');
    }
  } finally {
    await fh.close();
  }
}

/** --server, then SBUILD_SERVER, then the git config of the current clone, but only a clone of the bundle's project. */
async function chooseServer(p: RunParams, projectId: string): Promise<string> {
  if (p.server !== undefined && p.server !== '') return p.server;
  const fromEnv = process.env.SBUILD_SERVER;
  if (fromEnv !== undefined && fromEnv !== '') return fromEnv;
  const clone = await findClone(p.cwd).catch(() => undefined);
  if (clone !== undefined && clone.projectId === projectId) return clone.server;
  throw new UsageError('서버 주소가 필요합니다. --server나 SBUILD_SERVER로 주거나, 이 프로젝트의 클론 안에서 실행하세요');
}

/** Reads the credential and asks the server about it. Both end at the first Ctrl+C: there is no session to log out. */
async function openCredential(source: CredentialSource, cwd: string, client: ServerClient, projectId: string, deps: CommandDeps, job: Job): Promise<RunAccess> {
  deps.stderr.write(`${serverLine(client.baseUrl)}\n`);
  const host = { platform: process.platform, uid: process.getuid?.(), credentialsDirectory: process.env.CREDENTIALS_DIRECTORY };
  const secret = await job.until(
    source.kind === 'file' ? readCredentialFile(resolve(cwd, source.path), host) : readCredentialStdin(deps.prompter, job.signal),
  );
  return job.until(CredentialAccess.open(client, secret, projectId, () => deps.clock.now()));
}

export async function runCommand(p: RunParams, deps: CommandDeps): Promise<number> {
  const failed = (err: unknown): number => {
    if (p.credential === undefined) return failure(err, deps);
    reportFailure(err, deps);
    return credentialFailure(err);
  };
  const appEnded = (code: number): number => {
    if (p.credential === undefined) return code;
    if (code !== 0) deps.stderr.write(`${appExited(code)}\n`);
    return credentialAppExit(code);
  };
  let job: Job;
  let access: RunAccess;
  let ctx: RunContext;
  try {
    for (const v of p.dataVolumes) {
      // /app and /work belong to sbuild, and nothing may be mounted below them.
      if (!DOCKER_NAME.test(v.source) || !isMountPath(v.target)) throw new UsageError(`데이터 볼륨을 붙일 수 없는 경로입니다: ${v.target}`);
    }
    // What docker-args would refuse after login is refused here, before the user spends an OTP.
    if (new Set(p.dataVolumes.map((v) => v.target)).size !== p.dataVolumes.length) throw new UsageError('같은 경로에 데이터 볼륨을 둘 붙일 수 없습니다');
    if (p.dataVolumes.length > LIMITS.mounts) throw new UsageError(`데이터 볼륨은 ${LIMITS.mounts}개까지입니다`);
    if (p.publish.length > LIMITS.ports) throw new UsageError(`포트는 ${LIMITS.ports}개까지입니다`);
    const env = Object.entries({ ...p.fileEnv, ...p.env });
    if (env.length > LIMITS.env || !env.every(([k, v]) => isEnvKey(k) && isEnvValue(v))) throw new UsageError(`환경 변수는 ${LIMITS.env}개까지이고 SBUILD_로 시작할 수 없습니다`);
    if (p.args.length > LIMITS.commandArgs - 1 || !p.args.every(isCommandArg)) throw new UsageError('-- 뒤의 인자는 빈 문자열이나 NUL을 담을 수 없습니다');
    const bundlePath = resolve(p.cwd, p.bundlePath);
    if (!isBundleName(basename(bundlePath))) throw new UsageError('봉인 파일 이름은 영문자, 숫자, ".", "_", "-"로만 되어야 합니다');
    const header = await readHeader(bundlePath);
    const server = await chooseServer(p, header.projectId);
    const guard = await deps.guardMount();
    await assertBinds([dirname(bundlePath)], guard);
    const client = deps.client(server);
    job = new Job(deps, header.projectId);
    const helperImage = await job.untilForced(deps.helperImage(job.signal));
    ctx = { bundlePath, projectId: header.projectId, guard, helperImage, seccompProfile: deps.seccompProfile(), volumeBytes: runVolumeBytes(header.size) };
    // Raced against Ctrl+C, so a press before the questions ends the command instead of asking them.
    await job.until(sweep(deps.docker, header.projectId, job.ids.createdAtSec));
    access =
      p.credential === undefined
        ? new LoginAccess(client, await loginForJob(client, deps, job))
        : await openCredential(p.credential, p.cwd, client, header.projectId, deps, job);
  } catch (err) {
    return failed(err);
  }
  let monitor: SessionMonitor<SessionStatus> | undefined;
  let forced = false;
  // Set once the app has ended by itself: from then on nothing that stops the job changes the code.
  let own: number | undefined;
  try {
    const isLogin = access.kind === 'login';
    monitor = monitorSession(
      access,
      (reason) => {
        deps.stderr.write(`${isLogin ? sessionEnded(reason) : credentialEnded(reason)}\n`);
        job.cancel('session', reason);
      },
      deps.clock,
      access.classify,
      isLogin ? undefined : expiryWarner(() => deps.clock.now(), (text) => deps.stderr.write(text)),
    );
    const done = runApp(p, deps, job, access, ctx, (code) => (own = appEnded(code)));
    done.catch(() => undefined);
    return await Promise.race([
      done.catch(failed),
      job.forced.then(() => {
        forced = true;
        if (p.credential === undefined) return EXIT.INTERRUPTED;
        return own ?? credentialFailure(job.signal.reason);
      }),
    ]);
  } finally {
    monitor?.stop();
    if (forced) void access.close();
    else await access.close();
  }
}

async function runApp(p: RunParams, deps: CommandDeps, job: Job, access: RunAccess, ctx: RunContext, ended: (code: number) => number): Promise<number> {
  const keyBuffers: Buffer[] = [];
  try {
    const artifactKeys = await redeemKeys(job, access.artifactKeys(ctx.projectId, job.signal), (keys) => keys.map((k) => k.key));
    keyBuffers.push(...artifactKeys.map((k) => k.key));

    const volume = await job.createVolume('run', ctx.volumeBytes);
    await assertBinds([dirname(ctx.bundlePath)], ctx.guard);
    const helper = job.spawn(
      'helper',
      helperRunArgs({
        ids: job.ids,
        mode: 'unseal',
        image: ctx.helperImage,
        volume,
        bundleDir: dirname(ctx.bundlePath),
        seccompProfile: ctx.seccompProfile,
      }),
    );
    const frame = encodeFrame({
      mode: 'unseal',
      projectId: ctx.projectId,
      pingDeadlineSec: GUARD_DEADLINE_S,
      artifactKeys: artifactKeys.map((k) => ({ version: k.version, key: k.key })),
      bundleName: basename(ctx.bundlePath),
    });
    await job.until(job.writeFrame(helper, frame, keyBuffers));
    job.startPings();

    const ready = await job.helperEvent('ready');
    if (!isRunManifest(ready.run)) throw new UsageError('봉인 파일의 실행 설정이 올바르지 않습니다');
    const run: RunManifest = ready.run;
    deps.stderr.write(`봉인 파일을 풀었습니다: ${filesAndBytes(ready)}\n`);
    const about = bundleInfo(ready.bundle);
    deps.stderr.write(`${bundleLine(about)}\n`);
    // A notice only: what was sealed before a rotation keeps starting (M14 design 5.3).
    if (artifactKeys.some((k) => k.version === about.keyVersion && k.status === 'readonly')) deps.stderr.write(`${keyVersionRotated()}\n`);
    const mounted = appMountPaths({ writable: run.writable, dataVolumes: p.dataVolumes });
    const imageId = await ensureEnvImage(deps.docker, ctx.projectId, run.dockerfile, mounted, p.rebuildEnv, deps.stderr, job.signal);

    await assertBinds([], ctx.guard);
    const { env, envFile } = appEnv({ bundle: run.env, files: p.fileEnv, flags: p.env }, deps.platform ?? process.platform);
    const app = job.spawn(
      'app',
      appRunArgs({
        ids: job.ids,
        image: imageId,
        volume,
        // -p replaces the bundle's ports; the bundle's are published on 127.0.0.1 only.
        ports: p.publish.length > 0 ? p.publish : run.ports.map((port) => ({ host: port, container: port, bind: DEFAULT_PORT_BIND })),
        env,
        envFile: envFile !== undefined,
        writable: run.writable,
        networks: p.networks,
        dataVolumes: p.dataVolumes,
        guard: ctx.guard,
        // Arguments after -- replace the bundle's arguments; the program stays.
        command: p.args.length > 0 ? [run.command[0]!, ...p.args] : run.command,
        seccompProfile: ctx.seccompProfile,
      }),
      envFile,
    );
    // The volume must always have a container: the helper lets go only once the app holds it (5.7).
    const state = await waitRunning(deps, job, app.name, () => app.done);
    if (state === 'timeout') throw new AppNotStarted();
    if (state === 'running') job.send('helper', 'release');
    return ended(await job.until(app.code));
  } finally {
    for (const k of keyBuffers) k.fill(0);
    await job.cleanup();
  }
}

/** 'running' once docker says so; 'exited' if the app ended first (nothing holds the volume to hand over). */
async function waitRunning(deps: CommandDeps, job: Job, name: string, exited: () => boolean): Promise<'running' | 'exited' | 'timeout'> {
  const deadline = deps.clock.now() + APP_START_WAIT_MS;
  for (;;) {
    if (exited()) return 'exited';
    if (deps.clock.now() >= deadline) return 'timeout';
    const r = await job.until(deps.docker.run(['container', 'inspect', '--format', '{{.State.Running}}', name]));
    if (r.code === 0 && r.stdout.trim() === 'true') return 'running';
    await job.until(new Promise((r) => setTimeout(r, 100)));
  }
}
