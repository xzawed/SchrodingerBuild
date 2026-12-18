// How an editing start uses schrodinger.yml and its dev.target (M13 design 5.2, 5.3). No vscode: the flow in
// local-window.ts shows what this decides.

import type { BuiltinDevImage, ProjectConfig } from '@sbuild/ext-protocol';
import type { Target } from '@sbuild/targets';
import type { HostConfigRead } from './project-config-host.js';

export interface StartTarget {
  lang: BuiltinDevImage;
  target: Target;
  /** The build Dockerfile's plaintext: only ever docker's standard input. */
  dockerfile: string;
}

/** What a start uses. `config` never carries `dev.target`: a target to build from is `target`. */
export interface StartConfig {
  config: ProjectConfig | undefined;
  target?: StartTarget;
}

export type DevTargetStopId = 'devTargetConfigInvalid' | 'devTargetNeedsLanguage' | 'devTargetDockerfileUnreadable';

export type StartNotice = 'projectConfigUnknownKeys' | 'projectConfigDevInvalid' | 'projectConfigInvalid';

export type StartPlan =
  | { kind: 'go'; start: StartConfig; notices: StartNotice[] }
  /** Only the stop's button goes on, with `fallback`; nothing remembers that choice. */
  | { kind: 'stop'; id: DevTargetStopId | 'projectConfigUnreadable' | 'projectConfigInvalid'; fallback: StartConfig };

/** Errors that stop before the root is read: whether the file has a dev.target is unknown (design 5.2, L12). */
const ROOT_FIELDS: ReadonlySet<string> = new Set(['yaml', 'root', 'size']);

/**
 * The start a read allows. A file whose root cannot be read stops, with the defaults as the way out. A stated
 * `dev.target` stops on any error in the file, in `dev`, in the language or in the target's read, with the start "as
 * if there were no dev.target" as the way out; after a stop the user has read why, so that way warns of nothing.
 * `skipTarget` (the command) is the start without the target from the beginning: the same start, with the warnings a
 * file without `dev.target` gets (Grok review). A stated target that came without its read fails closed. Pure: a
 * fallback is never remembered.
 */
export function planStart(read: HostConfigRead, opts: { skipTarget: boolean }): StartPlan {
  switch (read.kind) {
    case 'none':
      return { kind: 'go', start: { config: undefined }, notices: [] };
    case 'unreadable':
      return { kind: 'stop', id: 'projectConfigUnreadable', fallback: { config: undefined } };
    case 'invalid':
      if (ROOT_FIELDS.has(read.field)) return { kind: 'stop', id: 'projectConfigInvalid', fallback: { config: undefined } };
      // Today's behaviour without a target: the file is dropped with a warning (M3-B design 5.6).
      if (!read.devTargetDeclared) return { kind: 'go', start: { config: undefined }, notices: ['projectConfigInvalid'] };
      return targetStop('devTargetConfigInvalid', { config: undefined }, ['projectConfigInvalid'], opts);
    case 'ok':
      return planConfig(read.config, read.target, opts);
  }
}

function planConfig(
  config: ProjectConfig,
  read: Extract<HostConfigRead, { kind: 'ok' }>['target'],
  opts: { skipTarget: boolean },
): StartPlan {
  const notices: StartNotice[] = config.unknownKeys > 0 ? ['projectConfigUnknownKeys'] : [];
  if (!config.devTargetDeclared) {
    if (config.devError !== undefined) notices.push('projectConfigDevInvalid');
    return { kind: 'go', start: { config }, notices };
  }
  const fallback: StartConfig = { config: withoutTarget(config) };
  // What a file without dev.target would warn of: its unknown keys, and a dev error other than the target's own.
  const skipped: StartNotice[] = [...notices, ...(fallback.config?.devError === undefined ? [] : ['projectConfigDevInvalid' as const])];
  if (config.devError !== undefined) return targetStop('devTargetConfigInvalid', fallback, skipped, opts);
  if (config.devImage?.kind !== 'builtin') return targetStop('devTargetNeedsLanguage', fallback, skipped, opts);
  if (opts.skipTarget) return { kind: 'go', start: fallback, notices: skipped };
  if (read === undefined || read.kind === 'dockerfileUnreadable') return targetStop('devTargetDockerfileUnreadable', fallback, skipped, opts);
  if (read.kind === 'configInvalid') return targetStop('devTargetConfigInvalid', fallback, skipped, opts);
  return {
    kind: 'go',
    start: { config: fallback.config, target: { lang: config.devImage.lang, target: read.target, dockerfile: read.dockerfile } },
    notices,
  };
}

function targetStop(id: DevTargetStopId, fallback: StartConfig, skipped: StartNotice[], opts: { skipTarget: boolean }): StartPlan {
  return opts.skipTarget ? { kind: 'go', start: fallback, notices: skipped } : { kind: 'stop', id, fallback };
}

/**
 * The file as if `dev` had no `target` key: `dev`'s other values stay only when they were valid (the parser already
 * drops `dev` on their errors, and keeps it without `target` when only the target was wrong). A copy; the read stays.
 */
function withoutTarget(config: ProjectConfig): ProjectConfig {
  const { dev, devError, ...rest } = config;
  return {
    ...rest,
    ignoredExclude: [...config.ignoredExclude],
    devTargetDeclared: false,
    ...(dev === undefined
      ? {}
      : { dev: { caches: [...dev.caches], ...(dev.memoryBytes === undefined ? {} : { memoryBytes: dev.memoryBytes }) } }),
    ...(devError === undefined || devError === 'dev.target' ? {} : { devError }),
  };
}
