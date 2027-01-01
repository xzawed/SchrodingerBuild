import { parseProjectConfig, type ProjectConfig } from '@sbuild/ext-protocol';
import { parseTarget } from '@sbuild/targets';
import { describe, expect, test } from 'vitest';
import { planStart, type StartPlan } from '../src/dev-target.js';
import { DEV_TARGET_STOP_IDS, devTargetStopText, type StopTextId } from '../src/dev-target-notices.js';
import { planTargetTmpfs } from '../src/container.js';
import type { HostConfigRead, TargetRead } from '../src/project-config-host.js';
import { BUILTIN_DEFAULTS } from '../src/dev-queue.js';
import { BUTTONS, MESSAGE_IDS } from '../src/prompt-ids.js';
import { prepareTargetImage, type TargetImageDeps } from '../src/target-start.js';
import manifest from '../package.json';

const TARGETS = `
targets:
  api:
    dir: services/api
    build:
      dockerfile: build.Dockerfile
      command: [make]
      artifacts: [out/api]
      caches: [/cache/deps]
    run:
      dockerfile: run.Dockerfile
      command: [./api]
`;

function config(yaml: string): ProjectConfig {
  return parseProjectConfig(yaml);
}

function ok(yaml: string, target?: TargetRead): HostConfigRead {
  return target === undefined ? { kind: 'ok', config: config(yaml) } : { kind: 'ok', config: config(yaml), target };
}

const GOOD_TARGET: TargetRead = { kind: 'ok', target: parseTarget(TARGETS, 'api'), dockerfile: 'FROM debian:bookworm\n' };
const WITH_TARGET = `devImage: cpp\ndev:\n  target: api\n  memory: 4g\n  caches: [pip]\n${TARGETS}`;

function stop(plan: StartPlan): Extract<StartPlan, { kind: 'stop' }> {
  if (plan.kind !== 'stop') throw new Error(`expected a stop, got ${plan.kind}`);
  return plan;
}

function go(plan: StartPlan): Extract<StartPlan, { kind: 'go' }> {
  if (plan.kind !== 'go') throw new Error(`expected go, got ${plan.kind} ${plan.id}`);
  return plan;
}

describe('planStart', () => {
  test('no dev.target goes as today', () => {
    expect(planStart({ kind: 'none' }, { skipTarget: false })).toEqual({ kind: 'go', start: { config: undefined }, notices: [] });

    const devOnly = go(planStart(ok('devImage: go\ndev:\n  memory: lots\n'), { skipTarget: false }));
    expect(devOnly.notices).toEqual(['projectConfigDevInvalid']);
    expect(devOnly.start.config?.dev).toBeUndefined();
    expect(devOnly.start.config?.devImage).toEqual({ kind: 'builtin', lang: 'go' });
    expect(devOnly.start.target).toBeUndefined();

    const field = go(planStart({ kind: 'invalid', field: 'devImage', devTargetDeclared: false }, { skipTarget: false }));
    expect(field).toEqual({ kind: 'go', start: { config: undefined }, notices: ['projectConfigInvalid'] });

    const unknown = go(planStart(ok('devImage: go\nlater: 1\n'), { skipTarget: false }));
    expect(unknown.notices).toEqual(['projectConfigUnknownKeys']);
  });

  test('an unreadable file stops with defaults as the way out', () => {
    expect(planStart({ kind: 'unreadable' }, { skipTarget: false })).toEqual({
      kind: 'stop',
      id: 'projectConfigUnreadable',
      fallback: { config: undefined },
    });
    for (const field of ['yaml', 'root', 'size'] as const) {
      expect(planStart({ kind: 'invalid', field, devTargetDeclared: false }, { skipTarget: false })).toEqual({
        kind: 'stop',
        id: 'projectConfigInvalid',
        fallback: { config: undefined },
      });
    }
  });

  test('a declared target stops on any config error', () => {
    const memory = stop(planStart(ok(`devImage: cpp\ndev:\n  target: api\n  memory: lots\n${TARGETS}`), { skipTarget: false }));
    expect(memory.id).toBe('devTargetConfigInvalid');
    expect(memory.fallback.config?.dev).toBeUndefined();
    expect(memory.fallback.config?.devImage).toEqual({ kind: 'builtin', lang: 'cpp' });

    const badName = stop(planStart(ok(`devImage: cpp\ndev:\n  target: Not_A_Name\n  memory: 4g\n  caches: [pip]\n${TARGETS}`), { skipTarget: false }));
    expect(badName.id).toBe('devTargetConfigInvalid');
    expect(badName.fallback.config?.dev).toEqual({ memoryBytes: 4 * 1024 ** 3, caches: ['pip'] });
    expect(badName.fallback.config?.devError).toBeUndefined();
    expect(badName.fallback.config?.devTargetDeclared).toBe(false);

    expect(planStart({ kind: 'invalid', field: 'devImage', devTargetDeclared: true }, { skipTarget: false })).toEqual({
      kind: 'stop',
      id: 'devTargetConfigInvalid',
      fallback: { config: undefined },
    });
    expect(stop(planStart({ kind: 'invalid', field: 'ignoredVault', devTargetDeclared: true }, { skipTarget: false })).id).toBe(
      'devTargetConfigInvalid',
    );
  });

  test('the target needs a language', () => {
    const ref = stop(planStart(ok(`devImage: registry.example.com/team/dev:1\ndev:\n  target: api\n${TARGETS}`, GOOD_TARGET), { skipTarget: false }));
    expect(ref.id).toBe('devTargetNeedsLanguage');
    expect(ref.fallback.config?.devImage).toEqual({ kind: 'image', ref: 'registry.example.com/team/dev:1' });
    expect(ref.fallback.config?.dev?.target).toBeUndefined();

    const none = stop(planStart(ok(`dev:\n  target: api\n${TARGETS}`, GOOD_TARGET), { skipTarget: false }));
    expect(none.id).toBe('devTargetNeedsLanguage');
    expect(none.fallback.config?.devImage).toBeUndefined();
  });

  test('target read results map to stops', () => {
    const invalid = stop(planStart(ok(WITH_TARGET, { kind: 'configInvalid' }), { skipTarget: false }));
    expect(invalid.id).toBe('devTargetConfigInvalid');
    expect(invalid.fallback.config?.dev).toEqual({ memoryBytes: 4 * 1024 ** 3, caches: ['pip'] });
    const unreadable = stop(planStart(ok(WITH_TARGET, { kind: 'dockerfileUnreadable' }), { skipTarget: false }));
    expect(unreadable.id).toBe('devTargetDockerfileUnreadable');
    expect(unreadable.fallback.config?.dev).toEqual({ memoryBytes: 4 * 1024 ** 3, caches: ['pip'] });
  });

  test('a good target goes with its language', () => {
    const plan = go(planStart(ok(WITH_TARGET, GOOD_TARGET), { skipTarget: false }));
    expect(plan.start.target).toEqual({ lang: 'cpp', target: GOOD_TARGET.kind === 'ok' ? GOOD_TARGET.target : undefined, dockerfile: 'FROM debian:bookworm\n' });
    expect(plan.start.config?.dev).toEqual({ memoryBytes: 4 * 1024 ** 3, caches: ['pip'] });
    expect(plan.start.config?.dev?.target).toBeUndefined();
    expect(plan.start.config?.devImage).toEqual({ kind: 'builtin', lang: 'cpp' });
    expect(plan.notices).toEqual([]);
    expect(go(planStart(ok(`${WITH_TARGET}later: 1\n`, GOOD_TARGET), { skipTarget: false })).notices).toEqual(['projectConfigUnknownKeys']);
  });

  test('skipTarget uses the fallback without stopping', () => {
    const cases: HostConfigRead[] = [
      ok(`devImage: cpp\ndev:\n  target: api\n  memory: lots\n${TARGETS}`),
      { kind: 'invalid', field: 'devImage', devTargetDeclared: true },
      ok(`devImage: registry.example.com/team/dev:1\ndev:\n  target: api\n${TARGETS}`, GOOD_TARGET),
      ok(WITH_TARGET, { kind: 'configInvalid' }),
      ok(WITH_TARGET, { kind: 'dockerfileUnreadable' }),
    ];
    const notices = [['projectConfigDevInvalid'], ['projectConfigInvalid'], [], [], []];
    for (const [i, read] of cases.entries()) {
      const stopped = stop(planStart(read, { skipTarget: false }));
      // The same start as the stop's way out, with the warnings of a file without dev.target.
      expect(planStart(read, { skipTarget: true })).toEqual({ kind: 'go', start: stopped.fallback, notices: notices[i] });
    }
    // Unknown keys are warned of on the command's start too (Grok review), and a target-only dev error is not.
    expect(go(planStart(ok(`${WITH_TARGET}later: 1\n`), { skipTarget: true })).notices).toEqual(['projectConfigUnknownKeys']);
    const badName = ok(`devImage: cpp\ndev:\n  target: Not_A_Name\n  memory: 4g\n${TARGETS}later: 1\n`);
    expect(go(planStart(badName, { skipTarget: true })).notices).toEqual(['projectConfigUnknownKeys']);

    // The command reads with withTarget: false, so a good target comes without its read.
    const skipped = go(planStart(ok(WITH_TARGET), { skipTarget: true }));
    expect(skipped.start.target).toBeUndefined();
    expect(skipped.start.config?.dev).toEqual({ memoryBytes: 4 * 1024 ** 3, caches: ['pip'] });
    expect(skipped.start.config?.devImage).toEqual({ kind: 'builtin', lang: 'cpp' });

    expect(planStart({ kind: 'unreadable' }, { skipTarget: true }).kind).toBe('stop');
    expect(stop(planStart({ kind: 'invalid', field: 'yaml', devTargetDeclared: false }, { skipTarget: true })).id).toBe('projectConfigInvalid');
  });

  test('a declared target without its read fails closed', () => {
    expect(stop(planStart(ok(WITH_TARGET), { skipTarget: false })).id).toBe('devTargetDockerfileUnreadable');
  });

  test('the fallback is not remembered', () => {
    const read = ok(WITH_TARGET, { kind: 'dockerfileUnreadable' });
    const before = structuredClone(read);
    expect(planStart(read, { skipTarget: true }).kind).toBe('go');
    expect(stop(planStart(read, { skipTarget: false })).id).toBe('devTargetDockerfileUnreadable');
    expect(read).toEqual(before);
  });
});

describe('stop texts', () => {
  const OPEN_TO_FIX = 'Dockerfile이나 schrodinger.yml을 고치려면 이 단추로 여세요.';

  test('stop texts carry no dynamic value', () => {
    const secretTargets = `
targets:
  secretname:
    dir: secretdir
    build:
      dockerfile: secret.Dockerfile
      command: [make, secretarg]
      artifacts: [out/secretbin]
      caches: [/cache/ok, /workspace/secretpath]
      writable: [/cache/secretpath]
    run:
      dockerfile: secretrun.Dockerfile
      command: [./secretbin]
`;
    const yaml = `devImage: cpp\ndev:\n  target: secretname\n${secretTargets}`;
    const target: TargetRead = { kind: 'ok', target: parseTarget(secretTargets, 'secretname'), dockerfile: 'FROM secretbase\n' };
    const ids = new Set<StopTextId>();
    for (const read of [
      ok(yaml),
      ok(yaml, { kind: 'configInvalid' }),
      ok(`devImage: secretname/image:1\ndev:\n  target: secretname\n${secretTargets}`, target),
      { kind: 'unreadable' } as const,
      { kind: 'invalid', field: 'yaml', devTargetDeclared: false } as const,
    ]) {
      const plan = planStart(read, { skipTarget: false });
      if (plan.kind === 'stop') ids.add(plan.id);
    }
    expect([...ids].sort()).toEqual(
      ['devTargetDockerfileUnreadable', 'devTargetConfigInvalid', 'devTargetNeedsLanguage', 'projectConfigUnreadable', 'projectConfigInvalid'].sort(),
    );
    const tmpfs = planTargetTmpfs({ caches: target.kind === 'ok' ? target.target.build.caches : [], writable: [], devCaches: [] });
    expect(tmpfs).toEqual({ kind: 'clash', at: 'build.caches[1]' });
    const at = tmpfs.kind === 'clash' ? tmpfs.at : '';

    const texts = [
      ...[...ids].map((id) => devTargetStopText(id, { field: 'yaml' })),
      ...DEV_TARGET_STOP_IDS.map((id) => devTargetStopText(id, { at, codes: ['musl', 'missing:bash'], proxy: true })),
    ];
    for (const text of texts) {
      expect(text).not.toContain('secret');
      expect(text).not.toContain('/cache/');
    }
    for (const id of ['devTargetHiddenContent', 'devTargetMountClash'] as const) {
      expect(devTargetStopText(id, { at })).toContain('build.caches[1]');
      expect(devTargetStopText(id, { at: 'build.writable[0]' })).toContain('build.writable[0]');
      // A key position is only ever build.caches[N] or build.writable[N]; anything else is left out.
      expect(devTargetStopText(id, { at: '/cache/secretpath' })).not.toContain('secretpath');
      expect(devTargetStopText(id, { at: 'targets.secretname.build.caches[0]' })).not.toContain('secretname');
    }
    expect(devTargetStopText('devTargetUnsupported', { codes: ['musl', 'missing:secret path' as never] })).not.toContain('secret');
  });

  test('only the build failure points at sbuild build and the proxy', () => {
    for (const id of DEV_TARGET_STOP_IDS) {
      const plain = devTargetStopText(id);
      expect(plain.endsWith(OPEN_TO_FIX)).toBe(true);
      expect(plain).not.toContain('sbuild.containerProxy');
      if (id !== 'devTargetBuildFailed' && id !== 'devTargetConfigInvalid') expect(plain).not.toContain('sbuild build');
    }
    expect(devTargetStopText('devTargetBuildFailed')).toContain('터미널에서 sbuild build를 실행하면');
    expect(devTargetStopText('devTargetBuildFailed', { proxy: true })).toContain('sbuild build는 sbuild.containerProxy를 쓰지 않아');
    expect(devTargetStopText('devTargetBuildFailed', { proxy: true }).endsWith(OPEN_TO_FIX)).toBe(true);
    expect(devTargetStopText('devTargetOverlayFailed', { proxy: true })).not.toContain('sbuild.containerProxy');
    // Docker could not confirm an image: no build failed, so no pointer to sbuild build or the proxy.
    expect(devTargetStopText('devTargetBuildFailed', { unverified: true, proxy: true })).toBe(
      `Docker에서 대상 환경 이미지를 확인하지 못해 대상 환경으로 시작하지 않습니다. ${OPEN_TO_FIX}`,
    );
    expect(devTargetStopText('devTargetOverlayFailed', { unverified: true })).toBe(
      `Docker에서 대상 환경 위에 얹은 개발 컨테이너 층을 확인하지 못해 대상 환경으로 시작하지 않습니다. ${OPEN_TO_FIX}`,
    );
    expect(devTargetStopText('devTargetUnsupported', { unverified: true })).toBe(
      `Docker에서 대상 환경 이미지로 편집기 컨테이너를 띄울 수 있는지 확인하지 못해 대상 환경으로 시작하지 않습니다. ${OPEN_TO_FIX}`,
    );
    expect(devTargetStopText('devTargetRejected', { unverified: true })).toBe(devTargetStopText('devTargetRejected'));
  });

  test('the language stop names the built-in languages', () => {
    expect(devTargetStopText('devTargetNeedsLanguage')).toContain('(go, python, rust, node, cpp, java, csharp)');
  });

  test('the codes of an unsupported image are listed', () => {
    expect(devTargetStopText('devTargetUnsupported', { codes: ['no-shell', 'missing:tar'] })).toContain(': /bin/sh가 없습니다. 이미지에 없는 도구: tar.');
    expect(devTargetStopText('devTargetUnsupported', { codes: ['hidden:0'] })).not.toContain(':');
    // Grok review (#285): a missing name may carry '+'.
    expect(devTargetStopText('devTargetUnsupported', { codes: ['missing:libstdc++'] })).toContain(': 이미지에 없는 도구: libstdc++.');
    expect(devTargetStopText('devTargetUnsupported')).not.toContain(':');
  });

  test('a file that cannot be read offers the defaults', () => {
    const unreadable = devTargetStopText('projectConfigUnreadable');
    expect(unreadable).toBe('schrodinger.yml을 읽지 못해 편집을 시작하지 않습니다. 이 파일을 고치려면 "이번만 기본 설정으로 열기"로 여세요.');
    expect(devTargetStopText('projectConfigInvalid', { field: 'size' })).toBe(
      'schrodinger.yml을 읽지 못해(size) 편집을 시작하지 않습니다. 이 파일을 고치려면 "이번만 기본 설정으로 열기"로 여세요.',
    );
    expect(devTargetStopText('projectConfigInvalid', { field: 'yaml' }).endsWith(OPEN_TO_FIX)).toBe(false);
  });
});

describe('prompt ids', () => {
  const STOPS = [
    'devTargetConfigInvalid',
    'devTargetNeedsLanguage',
    'devTargetDockerfileUnreadable',
    'devTargetBuildFailed',
    'devTargetOverlayFailed',
    'devTargetUnsupported',
    'devTargetHiddenContent',
    'devTargetRejected',
    'devTargetMountClash',
  ] as const;

  test('every target stop has the open-without-target button', () => {
    expect([...DEV_TARGET_STOP_IDS]).toEqual([...STOPS]);
    for (const id of STOPS) {
      expect(MESSAGE_IDS as readonly string[]).toContain(id);
      // The dev harness log redacts ids of 32 characters or more as tokens (dev-log.ts).
      expect(id.length).toBeLessThan(32);
      expect(BUTTONS[id]).toEqual({ open: '이번만 대상 환경 없이 열기' });
    }
    for (const id of ['projectConfigUnreadable', 'projectConfigInvalid'] as const) {
      expect(BUTTONS[id]).toEqual({ open: '이번만 기본 설정으로 열기' });
    }
  });

  // M13 Task 9: the start shows each stop as a modal with its one button; the dev harness dismisses it by default.
  test('every stop the start flow can show has its button', async () => {
    const seen = new Set<string>();
    const reads: HostConfigRead[] = [
      { kind: 'unreadable' },
      { kind: 'invalid', field: 'yaml', devTargetDeclared: false },
      { kind: 'invalid', field: 'devImage', devTargetDeclared: true },
      ok(`devImage: cpp\ndev:\n  target: api\n  memory: lots\n${TARGETS}`, GOOD_TARGET),
      ok(`dev:\n  target: api\n${TARGETS}`, GOOD_TARGET),
      ok(WITH_TARGET, { kind: 'dockerfileUnreadable' }),
      ok(WITH_TARGET, { kind: 'configInvalid' }),
      ok(WITH_TARGET),
    ];
    for (const read of reads) seen.add(stop(planStart(read, { skipTarget: false })).id);

    const ENV = `sha256:${'a'.repeat(64)}`;
    const OVERLAY = `sha256:${'b'.repeat(64)}`;
    const base: TargetImageDeps = {
      buildEnv: async () => ({ kind: 'ok', id: ENV, built: false }),
      facts: async (ref) => ({ id: ref, dev: ref === OVERLAY, lang: ref === OVERLAY ? 'cpp' : undefined, volumes: 0, sbuildEnv: 0, onBuild: 0, loader: {} }),
      imageId: async () => undefined,
      recipeHash: async () => 'c'.repeat(64),
      overlayOnEnv: async () => true,
      buildOverlay: async () => ({ kind: 'ok', id: OVERLAY }),
      removeImage: async () => {},
      runProbe: async () => ({ kind: 'ok' }),
    };
    const failures: Array<Partial<TargetImageDeps>> = [
      { buildEnv: async () => ({ kind: 'failed' }) },
      { buildOverlay: async () => ({ kind: 'failed' }) },
      { runProbe: async () => ({ kind: 'stop', codes: ['musl'] }) },
      { runProbe: async () => ({ kind: 'stop', codes: ['hidden:0'] }) },
      { runProbe: async () => ({ kind: 'stop', codes: ['link:0'] }) },
      { facts: async () => undefined },
      { facts: async (ref) => ({ id: ref, dev: false, lang: undefined, volumes: 0, sbuildEnv: 0, onBuild: 1, loader: {} }) },
    ];
    const target = parseTarget(TARGETS, 'api');
    for (const failure of failures) {
      const r = await prepareTargetImage(
        { ...base, ...failure },
        {
          projectId: '5b0d1d6e-4567-49ab-8def-0123456789ab',
          cloneId: '01234567-89ab-4cde-8f01-23456789abcd',
          lang: 'cpp',
          target,
          dockerfile: 'FROM debian\n',
          devCaches: [],
          imagesDir: 'images',
          seccompProfile: 'seccomp.json',
          signal: new AbortController().signal,
          step: () => {},
        },
      );
      if (r.kind === 'stop') seen.add(r.id);
    }
    const clash = planTargetTmpfs({ caches: ['/workspace/x'], writable: [], devCaches: [] });
    if (clash.kind === 'clash') seen.add('devTargetMountClash');

    expect([...seen].sort()).toEqual([...DEV_TARGET_STOP_IDS, 'projectConfigUnreadable', 'projectConfigInvalid'].sort());
    for (const id of seen) {
      expect(MESSAGE_IDS as readonly string[]).toContain(id);
      expect(Object.keys(BUTTONS[id as StopTextId])).toEqual(['open']);
      expect(BUILTIN_DEFAULTS[id as StopTextId]).toBe('dismiss');
    }
    // The command that skips the target is in the palette (no `when: false`), as the start is.
    const commands = manifest.contributes.commands.map((c) => c.command);
    expect(commands).toContain('sbuild.startEditingWithoutTarget');
    const hidden = manifest.contributes.menus.commandPalette.filter((m) => m.when === 'false').map((m) => m.command);
    expect(hidden).not.toContain('sbuild.startEditingWithoutTarget');
    expect(MESSAGE_IDS as readonly string[]).not.toContain('projectConfigDevTargetUnused');
  });
});
