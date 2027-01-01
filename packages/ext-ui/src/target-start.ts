// The image an editing start with dev.target runs (M13 design 5.3 step 4): the target's env image, the overlay on it,
// the probe, then the overlay's facts. No vscode: local-window.ts shows the progress and the stop, and gives the
// docker calls. A stop carries one of design 5.9's IDs, with only a key position or probe codes beside it (A1).

import type { BuiltinDevImage, DevCacheName } from '@sbuild/ext-protocol';
import type { Target } from '@sbuild/targets';
import { customImageVerdict, editorWritablePaths, planTargetTmpfs, type ImageFacts } from './container.js';
import type { DevTargetStop } from './dev-target-notices.js';
import type { TargetBuild } from './docker.js';
import { overlayTag, probeName, probeStop, type ProbeCode, type ProbeResult } from './target-image.js';

/** The docker work, given by the caller (docker.ts in the editor, fakes in tests). */
export interface TargetImageDeps {
  buildEnv(p: { projectId: string; dockerfile: string; proxy?: string; signal: AbortSignal }): Promise<TargetBuild<{ id: string; built: boolean }>>;
  facts(ref: string): Promise<ImageFacts | undefined>;
  imageId(ref: string): Promise<string | undefined>;
  recipeHash(): Promise<string>;
  overlayOnEnv(p: { envId: string; overlay: string }): Promise<boolean>;
  buildOverlay(p: {
    tag: string;
    projectId: string;
    envId: string;
    lang: BuiltinDevImage;
    imagesDir: string;
    proxy?: string;
    signal: AbortSignal;
  }): Promise<TargetBuild<{ id: string }>>;
  removeImage(ref: string): Promise<void>;
  runProbe(p: { name: string; image: string; projectId: string; seccompProfile: string; paths: readonly string[] }): Promise<ProbeResult>;
}

/** The steps the progress notice names, in order. */
export type TargetStep = 'env' | 'overlay' | 'probe';

export type TargetImage =
  /** `image` is the overlay's ID: the container runs what was checked, not a tag that could move. */
  | { kind: 'ok'; image: string; tmpfs: string[]; envBuilt: boolean; overlayBuilt: boolean }
  /**
   * `reason` is a fixed word for the log. `unverified`: docker could not confirm an image (no facts, another ID or
   * language, a probe that did not run to its end), which is neither a failed build nor something the image has or lacks.
   */
  | { kind: 'stop'; id: DevTargetStop; at?: string; codes?: ProbeCode[]; unverified?: true; reason: string };

const stop = (id: DevTargetStop, reason: string, more: { at?: string; codes?: ProbeCode[]; unverified?: true } = {}): TargetImage => ({
  kind: 'stop',
  id,
  reason,
  ...more,
});

/**
 * Design 5.3 step 4 in its order. The tmpfs plan first (no docker for a clash). The env image's ONBUILD triggers stop
 * before the overlay build, which would run them. An overlay tag already there is used only on the checked env
 * layers, by its ID, and removed otherwise. The probe gets every path, those that get no tmpfs too: a link or hidden
 * content there matters as much. The overlay's facts are judged with the tmpfs paths writable. A cancel is seen after
 * every step from the overlay on, so a canceled start runs no container; a probe already running ends first (60 s).
 */
export async function prepareTargetImage(
  deps: TargetImageDeps,
  p: {
    projectId: string;
    cloneId: string;
    lang: BuiltinDevImage;
    target: Target;
    dockerfile: string;
    devCaches: readonly DevCacheName[];
    proxy?: string;
    imagesDir: string;
    seccompProfile: string;
    signal: AbortSignal;
    step(step: TargetStep): void;
  },
): Promise<TargetImage> {
  const { caches, writable } = p.target.build;
  const tmpfs = planTargetTmpfs({ caches, writable, devCaches: p.devCaches });
  if (tmpfs.kind === 'clash') return stop('devTargetMountClash', 'tmpfs clash', { at: tmpfs.at });

  p.step('env');
  const env = await deps.buildEnv({ projectId: p.projectId, dockerfile: p.dockerfile, proxy: p.proxy, signal: p.signal });
  if (env.kind !== 'ok') return stop('devTargetBuildFailed', `env ${env.kind}`);
  const envFacts = await deps.facts(env.id);
  if (envFacts === undefined || envFacts.id !== env.id) return stop('devTargetBuildFailed', 'env unverified', { unverified: true });
  if (envFacts.onBuild > 0) return stop('devTargetRejected', 'env onbuild');

  p.step('overlay');
  const canceled = () => (p.signal.aborted ? stop('devTargetOverlayFailed', 'canceled') : undefined);
  const before = canceled();
  if (before !== undefined) return before;
  const tag = overlayTag(p.projectId, env.id, p.lang, await deps.recipeHash());
  let overlay = await deps.imageId(tag);
  const overlayBuilt = overlay === undefined;
  if (overlay !== undefined) {
    if (!(await deps.overlayOnEnv({ envId: env.id, overlay }))) {
      await deps.removeImage(tag);
      return stop('devTargetOverlayFailed', 'overlay off the env layers');
    }
  } else {
    const built = await deps.buildOverlay({
      tag,
      projectId: p.projectId,
      envId: env.id,
      lang: p.lang,
      imagesDir: p.imagesDir,
      proxy: p.proxy,
      signal: p.signal,
    });
    if (built.kind !== 'ok') return stop('devTargetOverlayFailed', `overlay ${built.kind}`);
    overlay = built.id;
  }

  const afterOverlay = canceled();
  if (afterOverlay !== undefined) return afterOverlay;
  p.step('probe');
  const probe = await deps.runProbe({
    name: probeName(p.cloneId),
    image: overlay,
    projectId: p.projectId,
    seccompProfile: p.seccompProfile,
    paths: [...caches, ...writable],
  });
  const afterProbe = canceled();
  if (afterProbe !== undefined) return afterProbe;
  if (probe.kind === 'failed') return stop('devTargetUnsupported', 'probe failed', { unverified: true });
  if (probe.kind === 'stop') {
    const s = probeStop(probe.codes, { caches: caches.length, writable: writable.length });
    return s.id === 'devTargetUnsupported'
      ? stop(s.id, `probe ${probe.codes.join(' ')}`, { codes: s.codes })
      : stop(s.id, `probe ${probe.codes.join(' ')}`, { at: s.at });
  }

  const facts = await deps.facts(overlay);
  const afterFacts = canceled();
  if (afterFacts !== undefined) return afterFacts;
  if (facts === undefined || facts.id !== overlay || facts.lang !== p.lang) return stop('devTargetOverlayFailed', 'overlay unverified', { unverified: true });
  const writableNow = editorWritablePaths({ devCaches: p.devCaches, targetTmpfs: tmpfs.tmpfs });
  if (customImageVerdict(facts, writableNow) !== 'ok') return stop('devTargetRejected', 'overlay rejected');
  return { kind: 'ok', image: facts.id, tmpfs: tmpfs.tmpfs, envBuilt: env.built, overlayBuilt };
}
