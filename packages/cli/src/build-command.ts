import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { ApiError, type ServerClient, type SessionMonitor, type SessionStatus } from '@sbuild/edit-client';
import { parseTargets, selectTarget, targetFilePath, TargetSelectError } from '@sbuild/targets';
import { UsageError } from './args.js';
import { sweep } from './cleanup.js';
import { buildMountPaths, buildRunArgs, cacheVolumeName, helperRunArgs, type GuardMount } from './docker-args.js';
import { assertBindSource } from './docker.js';
import { encodeFrame, MAX_DOCKERFILE_BYTES } from './helper/frame.js';
import { ensureEnvImage } from './images.js';
import { Cancelled, EXIT, Job, type CommandDeps } from './job.js';
import { describeError, filesAndBytes, serverLine, sessionEnded } from './messages.js';
import { makeOutDir, recheckOutDir, resolveOutDir, sweepPartialBundles } from './report-dir.js';
import { cloneHead, findClone, readEncryptedFile } from './repo.js';
import { CliSession, monitorSession, PromptCancelled } from './session.js';
import { GUARD_DEADLINE_S } from './timing.js';

export { EXIT, type CommandDeps } from './job.js';

interface BuildContext {
  root: string;
  projectId: string;
  /** The output folder's real path, checked to be outside the clone. */
  outDir: string;
  guard: GuardMount;
  helperImage: string;
  seccompProfile: string;
  client: ServerClient;
}

/** Every key buffer of a redeem reply, of either purpose. */
export function redeemedKeys(r: Awaited<ReturnType<ServerClient['redeemBuildToken']>>): Buffer[] {
  return r.purpose === 'build' ? [r.nameKey, ...r.keys.map((k) => k.key)] : r.artifactKeys.map((k) => k.key);
}

/** The keys of a job. Ones that arrive after the job stopped are zeroed: nothing will use them. */
export async function redeemKeys<T>(job: Job, redeeming: Promise<T>, keysOf: (reply: T) => Buffer[]): Promise<T> {
  try {
    return await job.until(redeeming);
  } catch (err) {
    void redeeming.then(
      (reply) => keysOf(reply).forEach((k) => k.fill(0)),
      () => undefined,
    );
    throw err;
  }
}

/** How long the helper may take to exit after `sealed` (or, for a test, after `exported`). */
export const HELPER_SETTLE_MS = 5_000;

/** UTC as YYYYMMDDTHHMMSSZ: no ':' that Windows refuses. */
export function utcStamp(nowMs: number): string {
  return new Date(nowMs).toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');
}

/** <UTC YYYYMMDDTHHMMSSZ>-<8 hex>.sbx: nothing from the source or the target (A5). */
export function bundleFileName(nowMs: number): string {
  return `${utcStamp(nowMs)}-${randomBytes(4).toString('hex')}.sbx`;
}

/** Docker Desktop binds a missing source as a new empty folder (S4), so each one is checked first. */
export async function assertBinds(dirs: string[], guard: GuardMount): Promise<void> {
  for (const dir of dirs) await assertBindSource(dir, 'dir');
  if (guard.kind === 'bind') await assertBindSource(guard.source, 'file');
}

/**
 * The login of a job. The first Ctrl+C ends a question (`CliSession.login` races each against the
 * job's signal) but lets a request in flight finish, so the session it made is logged out again. The
 * second ends the request too: a session the server may have made then stays until it expires.
 * The server's address comes before the questions and is itself none: with a piped stdin every answer is the next line.
 */
export function loginForJob(client: ServerClient, deps: CommandDeps, job: Job): Promise<CliSession> {
  deps.stderr.write(`${serverLine(client.baseUrl)}\n`);
  return job.untilForced(CliSession.login(client, deps.prompter, () => deps.clock.now(), job.signal));
}

/** Writes what went wrong. A stopped job has already said why. */
export function reportFailure(err: unknown, deps: CommandDeps): void {
  if (err instanceof Cancelled) return;
  deps.stderr.write(err instanceof PromptCancelled ? '\n중단했습니다.\n' : `sbuild: ${describeError(err)}\n`);
}

/** Exit code of an error: a command line or a target name the user can fix is a usage error. */
export function failure(err: unknown, deps: CommandDeps): number {
  reportFailure(err, deps);
  if (err instanceof Cancelled) return err.why === 'session' ? EXIT.SESSION_ENDED : EXIT.INTERRUPTED;
  if (err instanceof PromptCancelled) return EXIT.INTERRUPTED;
  return err instanceof UsageError || err instanceof TargetSelectError ? EXIT.USAGE : EXIT.FAILED;
}

/**
 * `sbuild build [<target>]` in the order of design 5.6. Everything that can fail without the user's
 * OTP is checked before login. Keys stay in memory until the frame is written, then they are zeroed.
 */
export async function buildCommand(p: { cwd: string; target?: string; outDir: string; rebuildEnv: boolean }, deps: CommandDeps): Promise<number> {
  let job: Job;
  let session: CliSession;
  let ctx: BuildContext;
  try {
    const clone = await findClone(p.cwd);
    // Checked by real path before the folder is made, so a link into the clone never gets a folder there.
    const made = await resolveOutDir({ cwd: p.cwd, cloneRoot: clone.root, out: p.outDir });
    await makeOutDir(made);
    const guard = await deps.guardMount();
    await assertBinds([clone.root, made], guard);
    const client = deps.client(clone.server);
    // Before the helper image, so the first Ctrl+C ends a build of it instead of leaving it to run on.
    job = new Job(deps, clone.projectId);
    const helperImage = await job.untilForced(deps.helperImage(job.signal));
    // Making the helper image can take minutes: checked again before the sweep deletes in the folder and before the login.
    const outDir = await job.until(recheckOutDir(made, clone.root));
    ctx = { root: clone.root, projectId: clone.projectId, outDir, guard, helperImage, seccompProfile: deps.seccompProfile(), client };
    // Raced against Ctrl+C, so a press before the questions ends the command instead of asking them.
    await job.until(sweep(deps.docker, clone.projectId, job.ids.createdAtSec));
    // A .partial left by a helper that was killed while it sealed.
    await job.until(sweepPartialBundles(outDir, deps.clock.now()));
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
    const done = runBuild(p, deps, job, session, ctx);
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
    // A second Ctrl+C means now: the token dies with this process anyway.
    if (forced) void session.logout();
    else await session.logout();
  }
}

async function runBuild(
  p: { target?: string; rebuildEnv: boolean },
  deps: CommandDeps,
  job: Job,
  session: CliSession,
  ctx: BuildContext,
): Promise<number> {
  const keyBuffers: Buffer[] = [];
  try {
    const issued = await job.until(ctx.client.issueBuildToken(session.accessToken, ctx.projectId, 'build'));
    const redeemed = await redeemKeys(job, ctx.client.redeemBuildToken(issued.token), redeemedKeys);
    // Every key the reply carried is zeroed in finally, whatever the purpose turned out to be.
    keyBuffers.push(...redeemedKeys(redeemed));
    if (redeemed.purpose !== 'build') throw new ApiError('redeemBuildToken', 200, 'BAD_RESPONSE');
    const getKey = (projectId: string, version: number) =>
      projectId === ctx.projectId ? redeemed.keys.find((k) => k.version === version)?.key : undefined;
    // Raced against the signal: a clone on a folder that does not answer must not outlast Ctrl+C.
    const read = async (path: string) => (await job.until(readEncryptedFile(ctx.root, redeemed.nameKey, path, getKey))).toString('utf8');

    // The configuration is read in memory only (design 5.1: the CLI's only plaintext).
    const config = await read('schrodinger.yml');
    const target = selectTarget(parseTargets(config), p.target);
    const buildDockerfile = await read(targetFilePath(target, target.build.dockerfile));
    const runDockerfile = await read(targetFilePath(target, target.run.dockerfile));
    // The frame would refuse it too, but without a name and after the volume was made.
    if (Buffer.byteLength(runDockerfile, 'utf8') > MAX_DOCKERFILE_BYTES) {
      throw new UsageError(`run.dockerfile의 파일이 ${MAX_DOCKERFILE_BYTES / 1024} KiB를 넘었습니다`);
    }
    const source = await cloneHead(ctx.root);
    deps.stderr.write(`빌드 대상: ${target.name}\n`);

    const volume = await job.createVolume('build', target.build.memoryBytes);
    // Login and the questions can take long: the folder is checked again right before it is bound.
    const outDir = await job.until(recheckOutDir(ctx.outDir, ctx.root));
    await assertBinds([ctx.root, outDir], ctx.guard);
    const helper = job.spawn(
      'helper',
      helperRunArgs({
        ids: job.ids,
        mode: 'build',
        image: ctx.helperImage,
        volume,
        cipherDir: ctx.root,
        sealedDir: outDir,
        seccompProfile: ctx.seccompProfile,
      }),
    );
    const active = redeemed.keys.find((k) => k.status === 'active');
    if (active === undefined) throw new ApiError('redeemBuildToken', 200, 'BAD_RESPONSE');
    const frame = encodeFrame({
      mode: 'build',
      projectId: ctx.projectId,
      activeVersion: active.version,
      pingDeadlineSec: GUARD_DEADLINE_S,
      deks: redeemed.keys.map((k) => ({ version: k.version, key: k.key })),
      nameKey: redeemed.nameKey,
      seal: {
        target: target.name,
        dir: target.dir,
        artifacts: target.build.artifacts,
        run: { dockerfile: runDockerfile, command: target.run.command, ports: target.run.ports, env: target.run.env, writable: target.run.writable },
        source,
        outputName: bundleFileName(deps.clock.now()),
      },
    });
    await job.until(job.writeFrame(helper, frame, keyBuffers));
    job.startPings();

    // The helper unpacks while the environment image builds.
    const caches = target.build.caches.map((path) => ({ volume: cacheVolumeName(ctx.projectId, path), path }));
    const mounted = buildMountPaths({ caches, writable: target.build.writable });
    const imageId = await ensureEnvImage(deps.docker, ctx.projectId, buildDockerfile, mounted, p.rebuildEnv, deps.stderr, job.signal);
    const ready = await job.helperEvent('ready');
    const skipped = Number(ready.skipped ?? 0);
    deps.stderr.write(`소스를 풀었습니다: ${filesAndBytes(ready)}${skipped > 0 ? `(심볼릭 링크 등 ${skipped}개는 건너뜀)` : ''}\n`);

    await assertBinds([], ctx.guard);
    const build = job.spawn(
      'build',
      buildRunArgs({
        ids: job.ids,
        image: imageId,
        volume,
        workdir: target.dir === '' ? '/work/src' : `/work/src/${target.dir}`,
        caches,
        writable: target.build.writable,
        network: target.build.network,
        guard: ctx.guard,
        command: target.build.command,
        seccompProfile: ctx.seccompProfile,
      }),
    );
    const code = await job.until(build.code);
    if (code !== 0) {
      job.send('helper', 'abort');
      deps.stderr.write(`빌드가 실패했습니다(종료 코드 ${code}).\n`);
      return code;
    }
    job.send('helper', `seal ${imageId}`);
    const sealed = await job.helperEvent('sealed');
    await job.settle('helper', HELPER_SETTLE_MS);
    deps.stdout.write(`봉인 파일: ${join(outDir, String(sealed.file))} (${filesAndBytes(sealed)})\n`);
    return EXIT.OK;
  } finally {
    for (const k of keyBuffers) k.fill(0);
    await job.cleanup();
  }
}
