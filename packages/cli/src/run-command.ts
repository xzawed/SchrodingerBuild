import { open, stat } from 'node:fs/promises';
import { basename, dirname, resolve } from 'node:path';
import { BUNDLE_HEADER_LENGTH, parseBundleHeader } from '@sbuild/crypto';
import { ApiError, type ServerClient, type SessionMonitor, type SessionStatus } from '@sbuild/edit-client';
import { isCommandArg, isEnvKey, isEnvValue, isMountPath, LIMITS } from '@sbuild/targets';
import { UsageError } from './args.js';
import { assertBinds, failure, loginForJob, redeemedKeys } from './build-command.js';
import { sweep } from './cleanup.js';
import { appRunArgs, DEFAULT_PORT_BIND, helperRunArgs, type GuardMount } from './docker-args.js';
import { encodeFrame, isBundleName, isRunManifest, type RunManifest } from './helper/frame.js';
import { ensureEnvImage } from './images.js';
import { AppNotStarted, EXIT, Job, type CommandDeps } from './job.js';
import { sessionEnded } from './messages.js';
import { findClone } from './repo.js';
import { CliSession, monitorSession } from './session.js';
import { GUARD_DEADLINE_S } from './timing.js';

const DOCKER_NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;
const MIB = 1024 * 1024;
/** How long to wait for the app container to be running before the helper lets the volume go. */
const APP_START_WAIT_MS = 60_000;


export interface RunParams {
  bundlePath: string;
  cwd: string;
  server?: string;
  publish: { host: number; container: number; bind: string }[];
  env: Record<string, string>;
  networks: string[];
  dataVolumes: { source: string; target: string }[];
  args: string[];
  rebuildEnv: boolean;
}

interface RunContext {
  bundlePath: string;
  projectId: string;
  guard: GuardMount;
  helperImage: string;
  seccompProfile: string;
  client: ServerClient;
  /** The tmpfs size: the unsealed files must fit. */
  volumeBytes: number;
}

/** The header only: project and key version. The CLI never opens the body (5.7: that would put artifacts in host memory). */
async function readHeader(path: string): Promise<{ projectId: string; size: number }> {
  const st = await stat(path).catch(() => undefined);
  if (st === undefined || !st.isFile()) throw new UsageError('봉인 파일이 없습니다');
  const fh = await open(path, 'r');
  try {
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

export async function runCommand(p: RunParams, deps: CommandDeps): Promise<number> {
  let job: Job;
  let session: CliSession;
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
    const env = Object.entries(p.env);
    if (env.length > LIMITS.env || !env.every(([k, v]) => isEnvKey(k) && isEnvValue(v))) throw new UsageError(`환경 변수는 ${LIMITS.env}개까지이고 SBUILD_로 시작할 수 없습니다`);
    if (p.args.length > LIMITS.commandArgs - 1 || !p.args.every(isCommandArg)) throw new UsageError('-- 뒤의 인자는 빈 문자열이나 NUL을 담을 수 없습니다');
    const bundlePath = resolve(p.cwd, p.bundlePath);
    if (!isBundleName(basename(bundlePath))) throw new UsageError('봉인 파일 이름은 영문자, 숫자, ".", "_", "-"로만 되어야 합니다');
    const header = await readHeader(bundlePath);
    const server = await chooseServer(p, header.projectId);
    const guard = await deps.guardMount();
    await assertBinds([dirname(bundlePath)], guard);
    const client = deps.client(server);
    const volumeBytes = Math.max(64 * MIB, 2 * header.size);
    ctx = { bundlePath, projectId: header.projectId, guard, helperImage: await deps.helperImage(), seccompProfile: deps.seccompProfile(), client, volumeBytes };
    job = new Job(deps, header.projectId);
    // Raced against Ctrl+C, so a press before the questions ends the command instead of asking them.
    await job.until(sweep(deps.docker, header.projectId, job.ids.createdAtSec));
    session = await loginForJob(client, deps, job);
  } catch (err) {
    return failure(err, deps);
  }
  let monitor: SessionMonitor<SessionStatus> | undefined;
  let forced = false;
  try {
    monitor = monitorSession(
      session,
      (reason) => {
        deps.stderr.write(`${sessionEnded(reason)}\n`);
        job.cancel('session', reason);
      },
      deps.clock,
    );
    const done = runApp(p, deps, job, session, ctx);
    done.catch(() => undefined);
    return await Promise.race([
      done.catch((err: unknown) => failure(err, deps)),
      job.forced.then(() => {
        forced = true;
        return EXIT.INTERRUPTED;
      }),
    ]);
  } finally {
    monitor?.stop();
    if (forced) void session.logout();
    else await session.logout();
  }
}

async function runApp(p: RunParams, deps: CommandDeps, job: Job, session: CliSession, ctx: RunContext): Promise<number> {
  const keyBuffers: Buffer[] = [];
  try {
    const issued = await job.until(ctx.client.issueBuildToken(session.accessToken, ctx.projectId, 'run'));
    const redeemed = await job.until(ctx.client.redeemBuildToken(issued.token));
    keyBuffers.push(...redeemedKeys(redeemed));
    if (redeemed.purpose !== 'run') throw new ApiError('redeemBuildToken', 200, 'BAD_RESPONSE');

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
      artifactKeys: redeemed.artifactKeys.map((k) => ({ version: k.version, key: k.key })),
      bundleName: basename(ctx.bundlePath),
    });
    await job.until(job.writeFrame(helper, frame, keyBuffers));
    job.startPings();

    const ready = await job.helperEvent('ready');
    if (!isRunManifest(ready.run)) throw new UsageError('봉인 파일의 실행 설정이 올바르지 않습니다');
    const run: RunManifest = ready.run;
    deps.stderr.write(`봉인 파일을 풀었습니다: 파일 ${ready.files}개, ${ready.bytes}바이트\n`);
    const imageId = await job.until(ensureEnvImage(deps.docker, ctx.projectId, run.dockerfile, p.rebuildEnv, deps.stderr));

    await assertBinds([], ctx.guard);
    const app = job.spawn(
      'app',
      appRunArgs({
        ids: job.ids,
        image: imageId,
        volume,
        // -p replaces the bundle's ports; the bundle's are published on 127.0.0.1 only.
        ports: p.publish.length > 0 ? p.publish : run.ports.map((port) => ({ host: port, container: port, bind: DEFAULT_PORT_BIND })),
        env: { ...run.env, ...p.env },
        writable: run.writable,
        networks: p.networks,
        dataVolumes: p.dataVolumes,
        guard: ctx.guard,
        // Arguments after -- replace the bundle's arguments; the program stays.
        command: p.args.length > 0 ? [run.command[0]!, ...p.args] : run.command,
        seccompProfile: ctx.seccompProfile,
      }),
    );
    // The volume must always have a container: the helper lets go only once the app holds it (5.7).
    const state = await waitRunning(deps, job, app.name, () => app.done);
    if (state === 'timeout') throw new AppNotStarted();
    if (state === 'running') job.send('helper', 'release');
    return await job.until(app.code);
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
