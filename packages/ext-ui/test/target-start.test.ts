import type { Target } from '@sbuild/targets';
import { expect, test } from 'vitest';
import type { ImageFacts } from '../src/container.js';
import type { ProbeResult } from '../src/target-image.js';
import { prepareTargetImage, type TargetImageDeps, type TargetStep } from '../src/target-start.js';

const PROJECT = '5b0d1d6e-4567-49ab-8def-0123456789ab';
const CLONE = '01234567-89ab-4cde-8f01-23456789abcd';
const ENV_ID = `sha256:${'a'.repeat(64)}`;
const OVERLAY_ID = `sha256:${'b'.repeat(64)}`;
const DOCKERFILE = 'FROM debian\nRUN echo CANARY-5e2a\n';

const target = (caches: string[], writable: string[] = []) =>
  ({ dir: 'svc', build: { dockerfile: 'build.Dockerfile', command: ['make'], artifacts: ['out'], caches, writable, network: false, memoryBytes: 0 } }) as unknown as Target;

const facts = (over: Partial<ImageFacts> = {}): ImageFacts => ({
  id: OVERLAY_ID,
  dev: true,
  lang: 'cpp',
  volumes: 0,
  sbuildEnv: 0,
  onBuild: 0,
  loader: {},
  ...over,
});

interface Fake {
  deps: TargetImageDeps;
  calls: string[];
  probePaths: string[][];
  probeImages: string[];
  removed: string[];
}

function fake(o: {
  env?: Awaited<ReturnType<TargetImageDeps['buildEnv']>>;
  envFacts?: ImageFacts | undefined;
  existing?: string;
  onEnv?: boolean;
  overlay?: Awaited<ReturnType<TargetImageDeps['buildOverlay']>>;
  probe?: ProbeResult;
  overlayFacts?: ImageFacts | undefined;
} = {}): Fake {
  const f: Fake = { calls: [], probePaths: [], probeImages: [], removed: [], deps: undefined as never };
  f.deps = {
    buildEnv: async (p) => {
      f.calls.push('buildEnv');
      expect(p.dockerfile).toBe(DOCKERFILE);
      return o.env ?? { kind: 'ok', id: ENV_ID, built: true };
    },
    facts: async (ref) => {
      f.calls.push(`facts ${ref === ENV_ID ? 'env' : ref === OVERLAY_ID ? 'overlay' : ref}`);
      return ref === ENV_ID
        ? 'envFacts' in o
          ? o.envFacts
          : facts({ id: ENV_ID, dev: false, lang: undefined })
        : 'overlayFacts' in o
          ? o.overlayFacts
          : facts();
    },
    imageId: async () => {
      f.calls.push('imageId');
      return o.existing;
    },
    recipeHash: async () => 'c'.repeat(64),
    overlayOnEnv: async (p) => {
      f.calls.push('overlayOnEnv');
      expect(p).toEqual({ envId: ENV_ID, overlay: o.existing });
      return o.onEnv ?? true;
    },
    buildOverlay: async (p) => {
      f.calls.push('buildOverlay');
      expect(p.envId).toBe(ENV_ID);
      expect(p.lang).toBe('cpp');
      expect(p.tag).toMatch(/^sbuild-devenv-5b0d1d6e:[0-9a-f]{12}$/);
      return o.overlay ?? { kind: 'ok', id: OVERLAY_ID };
    },
    removeImage: async (ref) => {
      f.calls.push('removeImage');
      f.removed.push(ref);
    },
    runProbe: async (p) => {
      f.calls.push('runProbe');
      f.probePaths.push([...p.paths]);
      f.probeImages.push(p.image);
      expect(p.name).toMatch(/^sbuild-probe-01234567-[0-9a-f]{6}$/);
      return o.probe ?? { kind: 'ok' };
    },
  };
  return f;
}

function run(f: Fake, t: Target = target(['/cache/deps', '/root/.cargo'], ['/out/tmp']), signal = new AbortController().signal) {
  const steps: TargetStep[] = [];
  const result = prepareTargetImage(f.deps, {
    projectId: PROJECT,
    cloneId: CLONE,
    lang: 'cpp',
    target: t,
    dockerfile: DOCKERFILE,
    devCaches: [],
    imagesDir: 'C:\\ext\\resources\\images',
    seccompProfile: 'C:\\ext\\resources\\seccomp.json',
    signal,
    step: (s) => steps.push(s),
  });
  return { result, steps };
}

test('a target start runs the env image, the overlay, the probe and the checks in order', async () => {
  const f = fake();
  const { result, steps } = run(f);
  expect(await result).toEqual({ kind: 'ok', image: OVERLAY_ID, tmpfs: ['/cache/deps', '/out/tmp'], envBuilt: true, overlayBuilt: true });
  expect(steps).toEqual(['env', 'overlay', 'probe']);
  expect(f.calls).toEqual(['buildEnv', 'facts env', 'imageId', 'buildOverlay', 'runProbe', 'facts overlay']);
  // Every path is probed, /root ones too; on the overlay's ID.
  expect(f.probePaths).toEqual([['/cache/deps', '/root/.cargo', '/out/tmp']]);
  expect(f.probeImages).toEqual([OVERLAY_ID]);
});

test('an existing overlay is used only on the checked env layers', async () => {
  const on = fake({ existing: OVERLAY_ID, onEnv: true, env: { kind: 'ok', id: ENV_ID, built: false } });
  expect(await run(on).result).toMatchObject({ kind: 'ok', image: OVERLAY_ID, envBuilt: false, overlayBuilt: false });
  expect(on.calls).toEqual(['buildEnv', 'facts env', 'imageId', 'overlayOnEnv', 'runProbe', 'facts overlay']);

  const off = fake({ existing: OVERLAY_ID, onEnv: false });
  expect(await run(off).result).toMatchObject({ kind: 'stop', id: 'devTargetOverlayFailed' });
  expect(off.removed).toHaveLength(1);
  expect(off.removed[0]).toMatch(/^sbuild-devenv-5b0d1d6e:[0-9a-f]{12}$/);
  expect(off.calls).not.toContain('buildOverlay');
  expect(off.calls).not.toContain('runProbe');
});

test('a clash stops before docker', async () => {
  for (const [t, at] of [
    [target(['/cache/deps', '/workspace/x']), 'build.caches[1]'],
    [target([], ['/usr/local/cargo']), 'build.writable[0]'],
    [target(['/root']), 'build.caches[0]'],
  ] as const) {
    const f = fake();
    expect(await run(f, t).result).toEqual({ kind: 'stop', id: 'devTargetMountClash', at, reason: 'tmpfs clash' });
    expect(f.calls).toEqual([]);
  }
});

test('each failing step stops with its notice', async () => {
  const cases: Array<[Parameters<typeof fake>[0], string, Record<string, unknown>?]> = [
    [{ env: { kind: 'failed' } }, 'devTargetBuildFailed'],
    [{ env: { kind: 'canceled' } }, 'devTargetBuildFailed'],
    // Docker could not confirm the image: not a build failure, and no pointer to sbuild build.
    [{ envFacts: undefined }, 'devTargetBuildFailed', { unverified: true }],
    [{ envFacts: facts({ id: OVERLAY_ID, dev: false, lang: undefined }) }, 'devTargetBuildFailed', { unverified: true }],
    [{ envFacts: facts({ id: ENV_ID, onBuild: 1 }) }, 'devTargetRejected'],
    [{ overlay: { kind: 'failed' } }, 'devTargetOverlayFailed'],
    [{ overlay: { kind: 'canceled' } }, 'devTargetOverlayFailed'],
    // The probe did not run to its end: nothing is known about the image.
    [{ probe: { kind: 'failed' } }, 'devTargetUnsupported', { unverified: true }],
    [{ probe: { kind: 'stop', codes: ['musl', 'missing:bash'] } }, 'devTargetUnsupported', { codes: ['musl', 'missing:bash'] }],
    [{ probe: { kind: 'stop', codes: ['hidden:2'] } }, 'devTargetHiddenContent', { at: 'build.writable[0]' }],
    [{ probe: { kind: 'stop', codes: ['hidden:0', 'link:1'] } }, 'devTargetMountClash', { at: 'build.caches[1]' }],
    // The overlay could not be confirmed: not the image's declarations, which only the verdict judges.
    [{ overlayFacts: undefined }, 'devTargetOverlayFailed', { unverified: true }],
    [{ overlayFacts: facts({ lang: 'rust' }) }, 'devTargetOverlayFailed', { unverified: true }],
    [{ overlayFacts: facts({ id: ENV_ID }) }, 'devTargetOverlayFailed', { unverified: true }],
    [{ overlayFacts: facts({ volumes: 1 }) }, 'devTargetRejected'],
    // A loader path into a tmpfs the target gets is writable in the editor container.
    [{ overlayFacts: facts({ loader: { libraryPath: '/out/tmp/lib' } }) }, 'devTargetRejected'],
  ];
  for (const [o, id, more] of cases) {
    const f = fake(o);
    const r = await run(f).result;
    expect(r).toMatchObject({ kind: 'stop', id, ...(more ?? {}) });
    if (more?.unverified === undefined) expect(r).not.toHaveProperty('unverified');
    // The log reason names no path and no Dockerfile text.
    if (r.kind === 'stop') expect(r.reason).not.toMatch(/\/|CANARY/);
  }
  // ONBUILD stops before the overlay build, which would run the triggers.
  const onbuild = fake({ envFacts: facts({ id: ENV_ID, onBuild: 1 }) });
  await run(onbuild).result;
  expect(onbuild.calls).toEqual(['buildEnv', 'facts env']);
});

test('a canceled start builds no overlay', async () => {
  const controller = new AbortController();
  const f = fake();
  f.deps.buildEnv = async () => {
    controller.abort();
    return { kind: 'ok', id: ENV_ID, built: true };
  };
  expect(await run(f, undefined, controller.signal).result).toMatchObject({ kind: 'stop', id: 'devTargetOverlayFailed' });
  expect(f.calls).not.toContain('buildOverlay');
});

test('a cancel after the overlay build starts no container', async () => {
  // Canceled while the existing overlay is checked, during the probe, or while the overlay's facts are read.
  const during = (step: 'overlayOnEnv' | 'runProbe' | 'facts') => {
    const controller = new AbortController();
    const f = fake({ existing: OVERLAY_ID });
    const inner = f.deps[step] as (...a: never[]) => Promise<unknown>;
    (f.deps as unknown as Record<string, unknown>)[step] = async (...a: never[]) => {
      const r = await inner(...a);
      if (step !== 'facts' || a[0] === (OVERLAY_ID as never)) controller.abort();
      return r;
    };
    return { f, signal: controller.signal };
  };
  for (const [step, last] of [
    ['overlayOnEnv', 'overlayOnEnv'],
    ['runProbe', 'runProbe'],
    ['facts', 'facts overlay'],
  ] as const) {
    const { f, signal } = during(step);
    expect(await run(f, undefined, signal).result, step).toMatchObject({ kind: 'stop', id: 'devTargetOverlayFailed', reason: 'canceled' });
    expect(f.calls.at(-1), step).toBe(last);
  }
});
