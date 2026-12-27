import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { ApiError, type ServerClient, type SessionMonitor, type SessionStatus } from '@sbuild/edit-client';
import { parseTargets, selectTarget, targetFilePath } from '@sbuild/targets';
import { UsageError } from './args.js';
import { assertBinds, failure, HELPER_SETTLE_MS, loginForJob, redeemedKeys, redeemKeys, utcStamp } from './build-command.js';
import { sweep } from './cleanup.js';
import { buildMountPaths, buildRunArgs, cacheVolumeName, helperRunArgs, type GuardMount } from './docker-args.js';
import { HelperError } from './helper/errors.js';
import { encodeFrame } from './helper/frame.js';
import { removeTreeNoFollow } from './helper/remove.js';
import { ensureEnvImage } from './images.js';
import { EXIT, Job, type CommandDeps } from './job.js';
import { filesAndBytes, helperFailed, reportsMissing, reportsNotSaved, reportsSaved, sessionEnded } from './messages.js';
import { COMMIT_BUDGET_MS, COMMIT_RETRY_DELAY_MS, commitReports, makeOutDir, recheckOutDir, resolveOutDir, sweepPartials } from './report-dir.js';
import { findClone, readEncryptedFile } from './repo.js';
import { CliSession, monitorSession } from './session.js';
import { GUARD_DEADLINE_S } from './timing.js';

interface TestContext {
  root: string;
  projectId: string;
  /** The output folder's real path, checked to be outside the clone. */
  reportsDir: string;
  guard: GuardMount;
  helperImage: string;
  seccompProfile: string;
  client: ServerClient;
}

/** Test seams of the commit: the host rename and removal, the clock and the wait between attempts. */
type CommitSeams = {
  rename?: (from: string, to: string) => Promise<void>;
  remove?: (path: string) => Promise<void>;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
};

/**
 * Removes a `.partial` the commit did not take, retried as the rename is: a share that holds it now
 * may let go in a moment. What the budget cannot remove the next start sweep takes (design 5.3 step 2).
 */
async function removePartial(path: string, seams: Required<Pick<CommitSeams, 'remove' | 'now' | 'sleep'>>): Promise<void> {
  const start = seams.now();
  for (;;) {
    try {
      await seams.remove(path);
      return;
    } catch {
      if (seams.now() - start + COMMIT_RETRY_DELAY_MS > COMMIT_BUDGET_MS) return;
      await seams.sleep(COMMIT_RETRY_DELAY_MS);
    }
  }
}

/** The reports folder's name: `<UTC>-<8 hex>`, nothing from the source or the target (M12 design 5.4). */
export function reportsDirName(nowMs: number): string {
  return `${utcStamp(nowMs)}-${randomBytes(4).toString('hex')}`;
}

/**
 * `sbuild test [<target>]` in the order of M12 design 5.3: the build's steps up to the container,
 * which runs `test.command`, then the reports the patterns pick are exported and committed by a host
 * rename. Exit codes are design 5.6: the test's own code, 1 for a passing test whose export failed,
 * 2, 3 and 130 as for a build.
 */
export async function testCommand(
  p: { cwd: string; target?: string; outDir: string; rebuildEnv: boolean; commit?: CommitSeams },
  deps: CommandDeps,
): Promise<number> {
  let job: Job;
  let session: CliSession;
  let ctx: TestContext;
  try {
    const clone = await findClone(p.cwd);
    // Checked by real path before the folder is made, so a link into the clone never gets a folder there.
    const made = await resolveOutDir({ cwd: p.cwd, cloneRoot: clone.root, out: p.outDir });
    await makeOutDir(made);
    const guard = await deps.guardMount();
    await assertBinds([clone.root, made], guard);
    const client = deps.client(clone.server);
    job = new Job(deps, clone.projectId);
    const helperImage = await job.untilForced(deps.helperImage(job.signal));
    // As in a build: checked again before the sweep deletes in the folder and before the login.
    const reportsDir = await job.until(recheckOutDir(made, clone.root));
    ctx = { root: clone.root, projectId: clone.projectId, reportsDir, guard, helperImage, seccompProfile: deps.seccompProfile(), client };
    await job.until(sweep(deps.docker, clone.projectId, job.ids.createdAtSec));
    // A .partial left by a second Ctrl+C or a killed CLI (design 5.3 step 2).
    await job.until(sweepPartials(reportsDir, deps.clock.now()));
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
    const done = runTest(p, deps, job, session, ctx);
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

async function runTest(
  p: { target?: string; rebuildEnv: boolean; commit?: CommitSeams },
  deps: CommandDeps,
  job: Job,
  session: CliSession,
  ctx: TestContext,
): Promise<number> {
  const keyBuffers: Buffer[] = [];
  /** `<dir>/<name>`: the reports folder this run asked the helper to write, until the host rename commits it. */
  let base: string | undefined;
  let committed = false;
  try {
    // The same token purpose as a build: the source needs the DEKs and the name key (design 5.3 step 3, L4).
    const issued = await job.until(ctx.client.issueBuildToken(session.accessToken, ctx.projectId, 'build'));
    const redeemed = await redeemKeys(job, ctx.client.redeemBuildToken(issued.token), redeemedKeys);
    keyBuffers.push(...redeemedKeys(redeemed));
    if (redeemed.purpose !== 'build') throw new ApiError('redeemBuildToken', 200, 'BAD_RESPONSE');
    const getKey = (projectId: string, version: number) =>
      projectId === ctx.projectId ? redeemed.keys.find((k) => k.version === version)?.key : undefined;
    // Raced against the signal: a clone on a folder that does not answer must not outlast Ctrl+C.
    const read = async (path: string) => (await job.until(readEncryptedFile(ctx.root, redeemed.nameKey, path, getKey))).toString('utf8');

    const config = await read('schrodinger.yml');
    const target = selectTarget(parseTargets(config), p.target);
    if (target.test === undefined) throw new UsageError(`대상 ${target.name}에 test 절이 없습니다`);
    const testSection = target.test;
    const buildDockerfile = await read(targetFilePath(target, target.build.dockerfile));
    deps.stderr.write(`시험 대상: ${target.name}\n`);

    const volume = await job.createVolume('build', target.build.memoryBytes);
    // Login and the questions can take long: the folder is checked again right before it is bound.
    const reportsDir = await job.until(recheckOutDir(ctx.reportsDir, ctx.root));
    await assertBinds([ctx.root, reportsDir], ctx.guard);
    const helper = job.spawn(
      'helper',
      helperRunArgs({ ids: job.ids, mode: 'test', image: ctx.helperImage, volume, cipherDir: ctx.root, reportsDir, seccompProfile: ctx.seccompProfile }),
    );
    const owner = deps.hostOwner();
    const frame = encodeFrame({
      mode: 'test',
      projectId: ctx.projectId,
      pingDeadlineSec: GUARD_DEADLINE_S,
      deks: redeemed.keys.map((k) => ({ version: k.version, key: k.key })),
      nameKey: redeemed.nameKey,
      test: { dir: target.dir, reports: testSection.reports },
      ...(owner === undefined ? {} : { owner }),
    });
    await job.until(job.writeFrame(helper, frame, keyBuffers));
    job.startPings();

    const caches = target.build.caches.map((path) => ({ volume: cacheVolumeName(ctx.projectId, path), path }));
    const mounted = buildMountPaths({ caches, writable: target.build.writable });
    const imageId = await ensureEnvImage(deps.docker, ctx.projectId, buildDockerfile, mounted, p.rebuildEnv, deps.stderr, job.signal);
    const ready = await job.helperEvent('ready');
    const skipped = Number(ready.skipped ?? 0);
    deps.stderr.write(`소스를 풀었습니다: ${filesAndBytes(ready)}${skipped > 0 ? `(심볼릭 링크 등 ${skipped}개는 건너뜀)` : ''}\n`);

    // The test container gets the guard and nothing else from the host (design 5.3 step 6, A4).
    await assertBinds([], ctx.guard);
    const test = job.spawn(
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
        command: testSection.command,
        seccompProfile: ctx.seccompProfile,
      }),
    );
    // A cancelled job rejects here, before any export: Ctrl+C or the session's end (design 5.3 step 10).
    const code = await job.until(test.code);
    // A cancel that landed as the test ended: nothing is exported, and the code is the cancel's (design 5.3 step 10).
    job.signal.throwIfAborted();
    if (code !== 0) deps.stderr.write(`시험이 실패했습니다(종료 코드 ${code}).\n`);
    if (testSection.reports.length === 0) {
      job.send('helper', 'abort');
      return code;
    }
    const exportFailed = () => {
      deps.stderr.write(`${reportsNotSaved()}\n`);
      return code === 0 ? EXIT.FAILED : code;
    };

    const name = reportsDirName(deps.clock.now());
    base = join(reportsDir, name);
    job.send('helper', `export ${code === 0 ? 'strict' : 'partial'} ${name}`);
    let exported;
    try {
      exported = await job.helperEvent('exported');
    } catch (err) {
      // An event already buffered is served after a cancel too (HelperEvents.next): the cancel wins.
      if (job.signal.aborted) throw job.signal.reason;
      if (!(err instanceof HelperError)) throw err;
      deps.stderr.write(`sbuild: ${helperFailed(err.code, err.detail, 'reports')}\n`);
      return exportFailed();
    }
    if (job.signal.aborted) throw job.signal.reason;
    const missing = Array.isArray(exported.missing) ? exported.missing.filter((i): i is number => typeof i === 'number') : [];
    if (missing.length > 0) deps.stderr.write(`${reportsMissing(missing)}\n`);
    // Every pattern of a partial export missed: the helper made no folder.
    if (Number(exported.files) === 0) return code;

    // The file sharing lets go of the folder once the helper container is gone (design 5.3 step 11).
    await job.settle('helper', HELPER_SETTLE_MS);
    const result = await commitReports({
      dir: reportsDir,
      name,
      signal: job.signal,
      now: p.commit?.now ?? (() => deps.clock.now()),
      sleep: p.commit?.sleep,
      rename: p.commit?.rename,
      remove: p.commit?.remove,
    });
    if (result === 'cancelled') throw job.signal.reason;
    if (result === 'failed') return exportFailed();
    committed = true;
    deps.stdout.write(`${reportsSaved(join(reportsDir, `${name}.reports`), Number(exported.files), Number(exported.bytes))}\n`);
    return code;
  } finally {
    for (const k of keyBuffers) k.fill(0);
    await job.cleanup();
    // Not committed: the helper has ended (or was given up on), so the partial folder goes (design 5.3 step 12),
    // and a `.reports` a cancelled commit could neither remove nor rename back while the helper held it.
    // Both names are this run's own: `name` is random.
    if (base !== undefined && !committed) {
      const seams = {
        remove: p.commit?.remove ?? removeTreeNoFollow,
        now: p.commit?.now ?? (() => deps.clock.now()),
        sleep: p.commit?.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms))),
      };
      await removePartial(`${base}.reports.partial`, seams);
      await removePartial(`${base}.reports`, seams);
    }
  }
}
