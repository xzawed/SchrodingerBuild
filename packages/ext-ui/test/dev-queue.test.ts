import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { BUILTIN_DEV_IMAGES } from '@sbuild/ext-protocol';
import { redactRecord } from '../src/dev-log.js';
import {
  BUILTIN_DEFAULTS,
  DEV_COMMAND_IDS,
  COMMIT_PLANT_HOOKS,
  COMMIT_PLANT_SIGNATURE,
  INDEX_LOCK_TEXT,
  MAX_COMMIT_STEP_MESSAGE,
  MAX_WRITE_STEP_PATHS,
  SCAN_VALUES,
  UI_GIT_STALE_MESSAGE,
  commitObjectFacts,
  commitPlant,
  commitStepMessage,
  commitStepResult,
  isPlantedCommitFile,
  m11MessageCanary,
  nulPaths,
  ownsIndexLock,
  uiGitCallResult,
  writeStepArgs,
  writeStepResult,
  JUNCTION_NAME,
  repoApplyVerdict,
  CANARY_FIXTURES,
  CANARY_SUFFIXES,
  FIXTURE_LANGS,
  HOST_CHECK_TIMEOUT_MS,
  HOST_GIT_COMMANDS,
  QueueError,
  boundPortCount,
  buttonLabel,
  channelCanary,
  countConflictMarkers,
  fixtureFiles,
  forwardedPort,
  gitActionResult,
  gitBlobId,
  m4DerivedCanary,
  m9DerivedCanary,
  HISTORY_CANARY_CHANNELS,
  HISTORY_PLANT_SIGNATURE,
  historyMatches,
  MAX_WRITE_BYTES,
  historyPlant,
  readHistorySummary,
  cloneHooksFolder,
  harnessGitEnv,
  insideFolder,
  markerCheckResult,
  parseCachedRaw,
  parseDfSize,
  plantCommands,
  countHostFiles,
  countStateFamilies,
  isChoice,
  isCopyOf,
  isSafeRelPath,
  lookupAnswer,
  parseAccount,
  parseJsonText,
  parseQueue,
  type Queue,
  pathHasPlainSegment,
  readGitSummary,
  HOLD_POLL_MS,
  holdPoll,
  holdStart,
  holdVerdict,
  resumeAt,
  stepAnswers,
  summarizePing,
  summarizeRepoVersions,
  summaryMatches,
  testResultCounts,
  treeDigest,
  excludedBy,
  expectedStopOpens,
  startStepResult,
  keepsWindow,
  switchesWindow,
} from '../src/dev-queue.js';
import { BUTTONS, MESSAGE_IDS, PICK_FOLDER_IDS, isButtonPrompt } from '../src/prompt-ids.js';
import { activeKey, detectNoticeKey, installAttemptsKey, noticeCountsKey, noticeKey } from '../src/state-keys.js';

const PROJECT = '0123abcd-0000-4000-8000-000000000001';

/** The Task 5 Step 6 example queue from the harness report. */
const STEP6 = {
  runId: 'step6-go-1',
  defaults: { detectNotice: 'later', leftoverContainer: 'dismiss' },
  steps: [
    { step: 'connect', server: 'http://127.0.0.1:18080', projectId: PROJECT, window: 'local' },
    { step: 'startEditing', account: 'dev1', devImage: 'go', window: 'local' },
    { step: 'waitFor', window: 'container', condition: { kind: 'wsEngineRunning' }, timeoutMs: 300000, pollMs: 2000 },
    { step: 'probe', window: 'container' },
    { step: 'writeFile', window: 'container', path: 'hello/main.go', content: 'package main\n\nfunc main() {}\n' },
    { step: 'wait', ms: 5000 },
    { step: 'stopEditing', window: 'container' },
    { step: 'probe', window: 'local' },
  ],
};

function at(fn: () => unknown): string {
  try {
    fn();
  } catch (err) {
    if (err instanceof QueueError) return err.at;
    throw err;
  }
  throw new Error('expected a QueueError');
}

describe('parseQueue', () => {
  it('accepts the Step 6 example queue', () => {
    const q = parseQueue(STEP6);
    expect(q.runId).toBe('step6-go-1');
    expect(q.steps.map((s) => s.step)).toEqual([
      'connect',
      'startEditing',
      'waitFor',
      'probe',
      'writeFile',
      'wait',
      'stopEditing',
      'probe',
    ]);
    expect(q.steps[1]).toEqual({ step: 'startEditing', account: 'dev1', devImage: 'go', window: 'local' });
    expect(q.steps[2]).toEqual({
      step: 'waitFor',
      window: 'container',
      condition: { kind: 'wsEngineRunning' },
      timeoutMs: 300000,
      pollMs: 2000,
    });
  });

  it('accepts every step kind', () => {
    const q = parseQueue({
      runId: 'all',
      steps: [
        { step: 'mark', label: 'before-save' },
        { step: 'renameFile', from: 'a.txt', to: 'b/c.txt' },
        { step: 'deleteFile', path: 'b', recursive: true },
        { step: 'mkdir', path: 'd/e' },
        { step: 'openUntitled', content: 'unsaved' },
        { step: 'hashWorkspace', paths: ['a.txt', 'b/c.txt'] },
        { step: 'languageCheck', path: 'main.go', completion: { line: 3, character: 5 }, definition: { line: 4, character: 2 }, diagnostics: true },
        { step: 'canaryWrite' },
        { step: 'cleanup' },
        { step: 'secretScan', values: ['canary'], targets: [{ kind: 'git', label: 'bare', path: 'C:\\e2e\\bare.git' }] },
        { step: 'waitFor', condition: { kind: 'stateCount', family: 'active', count: 0 }, timeoutMs: 1000 },
        { step: 'waitFor', condition: { kind: 'command', id: 'sbuild.ws.ping' }, timeoutMs: 1000 },
        { step: 'waitFor', condition: { kind: 'fileSha256', path: 'a/b.go', sha256: 'ab'.repeat(32) }, timeoutMs: 1000 },
        { step: 'conflictCopies', path: 'a/b.go' },
        { step: 'editUnsaved', path: 'a/b.go', content: 'typing' },
        { step: 'docState', path: 'a/b.go' },
      ],
    });
    expect(q.steps).toHaveLength(16);
    expect(at(() => parseQueue({ runId: 'x', steps: [{ step: 'waitFor', condition: { kind: 'fileSha256', path: 'a', sha256: 'AB' }, timeoutMs: 1 }] }))).toBe(
      'steps.0.condition.sha256',
    );
    expect(q.defaults).toEqual({});
  });

  it('names the offending field without its value', () => {
    expect(at(() => parseQueue({ runId: 'x', steps: [{ step: 'nope' }] }))).toBe('steps.0.step');
    expect(at(() => parseQueue({ runId: 'x', steps: [{ step: 'writeFile', path: '../escape', content: '' }] }))).toBe('steps.0.path');
    expect(at(() => parseQueue({ runId: 'x', steps: [{ step: 'probe', extra: 1 }] }))).toBe('steps.0.extra');
    expect(at(() => parseQueue({ runId: 'bad id', steps: [] }))).toBe('root.runId');
    expect(at(() => parseQueue({ runId: 'x', steps: [{ step: 'wait', ms: -1 }] }))).toBe('steps.0.ms');
    expect(at(() => parseQueue({ runId: 'x', steps: [{ step: 'waitFor', condition: { kind: 'x' }, timeoutMs: 1 }] }))).toBe(
      'steps.0.condition.kind',
    );
    const err = (() => {
      try {
        parseQueue({ runId: 'x', steps: [{ step: 'writeFile', path: '/abs/secret-name.go', content: 'secret' }] });
      } catch (e) {
        return e as Error;
      }
    })();
    expect(err?.message).not.toContain('secret');
  });

  it('parses secretScan targets and rejects relative paths, unknown profile folders and duplicate labels', () => {
    const q = parseQueue({
      runId: 'scan',
      steps: [
        {
          step: 'secretScan',
          window: 'container',
          values: ['canary', 'session', 'canary'],
          timeoutMs: 60000,
          targets: [
            { kind: 'path', label: 'cloneA', path: 'C:\\e2e\\a' },
            { kind: 'profile', label: 'globalStorage', dir: 'User/globalStorage' },
            { kind: 'command', label: 'inspect', argv: ['docker', 'inspect', '{container}'] },
            { kind: 'command', label: 'audit', argv: ['docker', 'exec', 'pg', 'psql'], cwd: 'D:\\repo' },
          ],
        },
      ],
    });
    expect(q.steps[0]).toEqual({
      step: 'secretScan',
      window: 'container',
      values: ['canary', 'session'],
      timeoutMs: 60000,
      targets: [
        { kind: 'path', label: 'cloneA', path: 'C:\\e2e\\a' },
        { kind: 'profile', label: 'globalStorage', dir: 'User/globalStorage' },
        { kind: 'command', label: 'inspect', argv: ['docker', 'inspect', '{container}'] },
        { kind: 'command', label: 'audit', argv: ['docker', 'exec', 'pg', 'psql'], cwd: 'D:\\repo' },
      ],
    });
    const scan = (s: Record<string, unknown>) => at(() => parseQueue({ runId: 'x', steps: [{ step: 'secretScan', values: ['canary'], ...s }] }));
    expect(scan({ targets: [{ kind: 'path', label: 'a', path: 'relative\\dir' }] })).toBe('steps.0.targets.0.path');
    expect(scan({ targets: [{ kind: 'profile', label: 'a', dir: 'User' }] })).toBe('steps.0.targets.0.dir');
    expect(scan({ targets: [{ kind: 'command', label: 'a', argv: [] }] })).toBe('steps.0.targets.0.argv');
    expect(scan({ targets: [{ kind: 'path', label: 'bad label', path: 'C:\\a' }] })).toBe('steps.0.targets.0.label');
    expect(scan({ targets: [] })).toBe('steps.0.targets');
    expect(
      scan({
        targets: [
          { kind: 'path', label: 'a', path: 'C:\\a' },
          { kind: 'path', label: 'a', path: 'C:\\b' },
        ],
      }),
    ).toBe('steps.0.targets');
    expect(at(() => parseQueue({ runId: 'x', steps: [{ step: 'secretScan', values: ['other'], targets: [] }] }))).toBe('steps.0.values');
    expect(at(() => parseQueue({ runId: 'x', steps: [{ step: 'secretScan', targets: [{ kind: 'path', label: 'a', path: 'C:\\a' }] }] }))).toBe(
      'steps.0.values',
    );
  });

  it('parses path and profile scan options and rejects malformed options', () => {
    const options = {
      modifiedSinceMs: 0,
      skipExtensions: ['.vhdx', '.abcdef0123456789'],
      maxFileBytes: 1024,
      skipDirs: ['cache', 'a/b'],
      locations: true as const,
      maxFiles: 0,
    };
    const q = parseQueue({
      runId: 'scan-opts',
      steps: [
        {
          step: 'secretScan',
          values: ['canary'],
          targets: [
            { kind: 'path', label: 'tree', path: 'C:\\e2e\\a', options },
            { kind: 'profile', label: 'logs', dir: 'logs', options: { locations: true } },
          ],
        },
      ],
    });
    expect(q.steps[0]).toEqual({
      step: 'secretScan',
      values: ['canary'],
      targets: [
        { kind: 'path', label: 'tree', path: 'C:\\e2e\\a', options },
        { kind: 'profile', label: 'logs', dir: 'logs', options: { locations: true } },
      ],
    });
    const scan = (target: Record<string, unknown>) =>
      at(() => parseQueue({ runId: 'x', steps: [{ step: 'secretScan', values: ['canary'], targets: [target] }] }));
    const path = (extra: Record<string, unknown>) => scan({ kind: 'path', label: 'a', path: 'C:\\a', options: extra });
    expect(path({ modifiedSinceMs: -1 })).toBe('steps.0.targets.0.options.modifiedSinceMs');
    expect(path({ modifiedSinceMs: 1.5 })).toBe('steps.0.targets.0.options.modifiedSinceMs');
    expect(path({ modifiedSinceMs: Number.MAX_SAFE_INTEGER + 1 })).toBe('steps.0.targets.0.options.modifiedSinceMs');
    expect(path({ modifiedSinceMs: '0' })).toBe('steps.0.targets.0.options.modifiedSinceMs');
    expect(path({ maxFileBytes: 0 })).toBe('steps.0.targets.0.options.maxFileBytes');
    expect(path({ maxFileBytes: -1 })).toBe('steps.0.targets.0.options.maxFileBytes');
    expect(path({ maxFileBytes: 1.5 })).toBe('steps.0.targets.0.options.maxFileBytes');
    expect(path({ skipExtensions: ['.VHDX'] })).toBe('steps.0.targets.0.options.skipExtensions');
    expect(path({ skipExtensions: ['vhdx'] })).toBe('steps.0.targets.0.options.skipExtensions');
    expect(path({ skipExtensions: ['.'] })).toBe('steps.0.targets.0.options.skipExtensions');
    expect(path({ skipExtensions: Array.from({ length: 33 }, () => '.a') })).toBe('steps.0.targets.0.options.skipExtensions');
    expect(path({ skipDirs: ['../x'] })).toBe('steps.0.targets.0.options.skipDirs');
    expect(path({ skipDirs: ['/abs'] })).toBe('steps.0.targets.0.options.skipDirs');
    expect(path({ skipDirs: ['a\\b'] })).toBe('steps.0.targets.0.options.skipDirs');
    expect(path({ skipDirs: 'cache' })).toBe('steps.0.targets.0.options.skipDirs');
    expect(path({ skipDirs: Array.from({ length: 65 }, (_, i) => `d${i}`) })).toBe('steps.0.targets.0.options.skipDirs');
    expect(path({ maxFiles: -1 })).toBe('steps.0.targets.0.options.maxFiles');
    expect(path({ maxFiles: 0.5 })).toBe('steps.0.targets.0.options.maxFiles');
    expect(path({ maxFiles: '0' })).toBe('steps.0.targets.0.options.maxFiles');
    expect(path({ locations: false })).toBe('steps.0.targets.0.options.locations');
    expect(path({ locations: 'true' })).toBe('steps.0.targets.0.options.locations');
    expect(path({ extra: 1 })).toBe('steps.0.targets.0.options.extra');
    expect(scan({ kind: 'path', label: 'a', path: 'C:\\a', options: [] })).toBe('steps.0.targets.0.options');
    expect(scan({ kind: 'git', label: 'a', path: 'C:\\a', options: { locations: true } })).toBe('steps.0.targets.0.options');
    expect(scan({ kind: 'command', label: 'a', argv: ['docker'], options: { locations: true } })).toBe('steps.0.targets.0.options');
    expect(scan({ kind: 'profile', label: 'a', dir: 'logs', options: { nope: true } })).toBe('steps.0.targets.0.options.nope');
  });

  it('refuses secret answers in the queue: e-mail, password and OTP come from the accounts file', () => {
    for (const id of ['email', 'password', 'otp']) {
      expect(at(() => parseQueue({ runId: 'x', steps: [{ step: 'probe', answers: { [id]: 'v' } }] }))).toBe(`steps.0.answers.${id}`);
    }
  });

  it('checks answer ids and button choices; defaults take only button prompts', () => {
    expect(at(() => parseQueue({ runId: 'x', steps: [{ step: 'probe', answers: { unknown: 'v' } }] }))).toBe('steps.0.answers.unknown');
    expect(at(() => parseQueue({ runId: 'x', steps: [{ step: 'probe', answers: { detectNotice: 'maybe' } }] }))).toBe(
      'steps.0.answers.detectNotice',
    );
    expect(at(() => parseQueue({ runId: 'x', steps: [{ step: 'probe', answers: { devImage: 'cobol' } }] }))).toBe('steps.0.answers.devImage');
    expect(parseQueue({ runId: 'x', steps: [{ step: 'probe', answers: { devImage: 'rust' } }] }).steps[0]).toEqual({ step: 'probe', answers: { devImage: 'rust' } });
    expect(at(() => parseQueue({ runId: 'x', defaults: { server: 'https://a' }, steps: [] }))).toBe('defaults.server');
    const q = parseQueue({
      runId: 'x',
      defaults: { leftoverContainer: 'cleanup', detectNotice: 'dismiss' },
      steps: [{ step: 'probe', answers: { server: 'https://a.example', projectId: PROJECT, devImage: 'python', connected: 'start' } }],
    });
    expect(q.defaults).toEqual({ leftoverContainer: 'cleanup', detectNotice: 'dismiss' });
  });

  it('accepts the M2-B2 measurement steps and fields', () => {
    const q = parseQueue({
      runId: 'b2',
      steps: [
        { step: 'editCanary', path: 'a/b.go' },
        { step: 'openUntitled', canary: true },
        { step: 'canaryWrite', dir: 'ignored-canary' },
        { step: 'docState', path: 'a/b.go', matchCanary: true },
        { step: 'endNow', reason: 'expired' },
        { step: 'endNow', reason: 'revoked' },
        { step: 'endNow', reason: 'unreachable' },
        { step: 'hostFiles', dir: 'drafts' },
        { step: 'hostFiles', dir: 'ignored' },
        { step: 'repoVersion', path: 'a/b.go' },
        { step: 'untitledCount' },
        { step: 'conflictCopies', path: 'a/b.go', kind: 'draft', matchCanary: true },
        { step: 'conflictCopies', path: 'a/b.go', kind: 'conflict' },
        { step: 'waitFor', condition: { kind: 'fileMatchesCanary', path: 'ignored-canary/x' }, timeoutMs: 1000 },
        { step: 'secretScan', values: ['canary'], targets: [{ kind: 'profile', label: 'backups', dir: 'Backups' }] },
      ],
    });
    expect(q.steps).toEqual([
      { step: 'editCanary', path: 'a/b.go' },
      { step: 'openUntitled', canary: true },
      { step: 'canaryWrite', dir: 'ignored-canary' },
      { step: 'docState', path: 'a/b.go', matchCanary: true },
      { step: 'endNow', reason: 'expired' },
      { step: 'endNow', reason: 'revoked' },
      { step: 'endNow', reason: 'unreachable' },
      { step: 'hostFiles', dir: 'drafts' },
      { step: 'hostFiles', dir: 'ignored' },
      { step: 'repoVersion', path: 'a/b.go' },
      { step: 'untitledCount' },
      { step: 'conflictCopies', path: 'a/b.go', kind: 'draft', matchCanary: true },
      { step: 'conflictCopies', path: 'a/b.go', kind: 'conflict' },
      { step: 'waitFor', condition: { kind: 'fileMatchesCanary', path: 'ignored-canary/x' }, timeoutMs: 1000 },
      { step: 'secretScan', values: ['canary'], targets: [{ kind: 'profile', label: 'backups', dir: 'Backups' }] },
    ]);
  });

  it('keeps the M2-B1 forms of the extended steps', () => {
    const q = parseQueue({
      runId: 'b1',
      steps: [
        { step: 'canaryWrite' },
        { step: 'docState', path: 'a' },
        { step: 'conflictCopies', path: 'a' },
        { step: 'openUntitled', content: '' },
      ],
    });
    expect(q.steps).toEqual([
      { step: 'canaryWrite' },
      { step: 'docState', path: 'a' },
      { step: 'conflictCopies', path: 'a' },
      { step: 'openUntitled', content: '' },
    ]);
  });

  it('rejects malformed M2-B2 steps by field name', () => {
    const one = (s: Record<string, unknown>) => at(() => parseQueue({ runId: 'x', steps: [s] }));
    expect(one({ step: 'editCanary', path: '../x' })).toBe('steps.0.path');
    expect(one({ step: 'editCanary', path: 'a', content: 'x' })).toBe('steps.0.content');
    expect(one({ step: 'openUntitled' })).toBe('steps.0.content');
    expect(one({ step: 'openUntitled', content: 'x', canary: true })).toBe('steps.0.canary');
    expect(one({ step: 'openUntitled', canary: false })).toBe('steps.0.canary');
    expect(one({ step: 'openUntitled', canary: 'yes' })).toBe('steps.0.canary');
    expect(one({ step: 'canaryWrite', dir: '/abs' })).toBe('steps.0.dir');
    expect(one({ step: 'canaryWrite', dir: 'a/../b' })).toBe('steps.0.dir');
    expect(one({ step: 'docState', path: 'a', matchCanary: false })).toBe('steps.0.matchCanary');
    expect(one({ step: 'endNow' })).toBe('steps.0.reason');
    expect(one({ step: 'endNow', reason: 'stopped' })).toBe('steps.0.reason');
    expect(one({ step: 'endNow', reason: 'container_gone' })).toBe('steps.0.reason');
    expect(one({ step: 'hostFiles', dir: 'repo' })).toBe('steps.0.dir');
    expect(one({ step: 'hostFiles' })).toBe('steps.0.dir');
    expect(one({ step: 'repoVersion', path: 'C:/x' })).toBe('steps.0.path');
    expect(one({ step: 'untitledCount', path: 'a' })).toBe('steps.0.path');
    expect(one({ step: 'conflictCopies', path: 'a', kind: 'backup' })).toBe('steps.0.kind');
    expect(one({ step: 'conflictCopies', path: 'a', matchCanary: 1 })).toBe('steps.0.matchCanary');
    expect(one({ step: 'mkdir', path: 'a', kind: 'draft' })).toBe('steps.0.kind');
    expect(one({ step: 'waitFor', condition: { kind: 'fileMatchesCanary', path: '..' }, timeoutMs: 1 })).toBe('steps.0.condition.path');
    expect(one({ step: 'waitFor', condition: { kind: 'fileMatchesCanary', path: 'a', sha256: 'ab'.repeat(32) }, timeoutMs: 1 })).toBe(
      'steps.0.condition.sha256',
    );
  });

  it('rejects the removed stop confirmation as an unknown id', () => {
    expect(at(() => parseQueue({ runId: 'x', defaults: { untitledModal: 'continue' }, steps: [] }))).toBe('defaults.untitledModal');
    expect(at(() => parseQueue({ runId: 'x', steps: [{ step: 'probe', answers: { untitledModal: 'continue' } }] }))).toBe(
      'steps.0.answers.untitledModal',
    );
  });
});

describe('isSafeRelPath', () => {
  it('accepts workspace-relative slash paths only', () => {
    expect(isSafeRelPath('a/b.txt')).toBe(true);
    expect(isSafeRelPath('.gitignore')).toBe(true);
    for (const bad of ['', '/a', 'a//b', 'a/../b', './a', 'a\\b', 'C:/x', 'a/.', '..', 'a\0b', 5]) {
      expect(isSafeRelPath(bad)).toBe(false);
    }
  });
});

describe('prompt answers', () => {
  it('step answer, then queue default, then built-in default', () => {
    expect(lookupAnswer('detectNotice', { detectNotice: 'start' }, { detectNotice: 'later' })).toBe('start');
    expect(lookupAnswer('detectNotice', {}, { detectNotice: 'dismiss' })).toBe('dismiss');
    expect(lookupAnswer('detectNotice', undefined, {})).toBe('later');
    expect(lookupAnswer('notProtected', undefined, {})).toBe('dismiss');
    expect(lookupAnswer('untitledModal', undefined, {})).toBeUndefined();
    expect(lookupAnswer('leftoverContainer', undefined, {})).toBe('dismiss');
    expect(lookupAnswer('server', undefined, {})).toBeUndefined();
    expect(lookupAnswer('toString', undefined, {})).toBeUndefined();
  });

  it('step fields double as answers and the step answers override them', () => {
    const [connect] = parseQueue({ runId: 'x', steps: [{ step: 'connect', server: 'https://a.example', projectId: PROJECT }] }).steps;
    expect(stepAnswers(connect)).toEqual({ server: 'https://a.example', projectId: PROJECT });
    const [start] = parseQueue({
      runId: 'x',
      steps: [{ step: 'startEditing', devImage: 'go', answers: { devImage: 'python', notProtected: 'connect' } }],
    }).steps;
    expect(stepAnswers(start)).toEqual({ devImage: 'python', notProtected: 'connect' });
  });

  it('maps choice ids to the button labels the flows use; dismiss means no button', () => {
    expect(buttonLabel('detectNotice', 'start')).toBe(BUTTONS.detectNotice.start);
    expect(buttonLabel('leftoverContainer', 'cleanup')).toBe(BUTTONS.leftoverContainer.cleanup);
    expect(buttonLabel('notProtected', 'connect')).toBe(BUTTONS.notProtected.connect);
    expect(buttonLabel('detectNotice', 'dismiss')).toBeUndefined();
    expect(buttonLabel('detectNotice', undefined)).toBeUndefined();
    expect(buttonLabel('detectNotice', 'reconnect')).toBeUndefined();
  });

  it('answers the import source folder with an absolute path from a step only', () => {
    const [step] = parseQueue({ runId: 'x', steps: [{ step: 'probe', answers: { importSource: 'C:\\e2e\\old-code' } }] }).steps;
    expect(step.answers).toEqual({ importSource: 'C:\\e2e\\old-code' });
    expect(parseQueue({ runId: 'x', steps: [{ step: 'probe', answers: { importSource: '/srv/old' } }] }).steps[0].answers).toEqual({
      importSource: '/srv/old',
    });
    for (const bad of ['old-code', '.\\old', '', 'C:old']) {
      expect(at(() => parseQueue({ runId: 'x', steps: [{ step: 'probe', answers: { importSource: bad } }] }))).toBe(
        'steps.0.answers.importSource',
      );
    }
    expect(at(() => parseQueue({ runId: 'x', defaults: { importSource: 'C:\\e2e\\old' }, steps: [] }))).toBe('defaults.importSource');
  });

  it('the new modals dismiss unless a step or the queue answers them', () => {
    for (const id of ['rekeyConfirm', 'importConfirm', 'importNotConnected'] as const) {
      expect(lookupAnswer(id, undefined, {})).toBe('dismiss');
    }
    expect(buttonLabel('rekeyConfirm', 'proceed')).toBe(BUTTONS.rekeyConfirm.proceed);
    expect(buttonLabel('importConfirm', 'import')).toBe(BUTTONS.importConfirm.import);
    expect(buttonLabel('importNotConnected', 'connect')).toBe(BUTTONS.importNotConnected.connect);
    expect(parseQueue({ runId: 'x', defaults: { rekeyConfirm: 'proceed' }, steps: [{ step: 'probe', answers: { importConfirm: 'import' } }] }).defaults).toEqual({
      rekeyConfirm: 'proceed',
    });
    expect(at(() => parseQueue({ runId: 'x', defaults: { rekeyConfirm: 'import' }, steps: [] }))).toBe('defaults.rekeyConfirm');
  });

  it('every rekey and import notification has a stable id', () => {
    for (const id of [
      'rekeyNotHere',
      'rekeyNotReady',
      'rekeyConfirm',
      'rekeyInProgress',
      'rekeyStale',
      'rekeyLeaseLost',
      'rekeyIncomplete',
      'rekeyDone',
      'rekeyFailed',
      'importNotConnected',
      'importRepoNotEmpty',
      'importSourceInvalid',
      'importConfirm',
      'importDone',
      'importNotEmpty',
      'importTooLarge',
      'importFailed',
    ]) {
      expect((MESSAGE_IDS as readonly string[]).includes(id)).toBe(true);
    }
    expect(PICK_FOLDER_IDS).toEqual(['importSource']);
  });

  it('every built-in default is a valid choice and every button prompt is a message id', () => {
    for (const [id, choice] of Object.entries(BUILTIN_DEFAULTS)) {
      expect(isButtonPrompt(id)).toBe(true);
      if (isButtonPrompt(id)) expect(isChoice(id, choice)).toBe(true);
    }
    for (const id of Object.keys(BUTTONS)) expect((MESSAGE_IDS as readonly string[]).includes(id)).toBe(true);
    // A run without a person goes on writing, but does not stand still until the session expires.
    expect(BUILTIN_DEFAULTS).toMatchObject({ endWriting: 'dismiss', endWritingStuck: 'now' });
    for (const id of ['endWriting', 'endWritingStuck'] as const) expect(Object.keys(BUTTONS[id]).sort()).toEqual(['keep', 'now']);
    // A measurement logs in to the server its queue names, without a person at the first login of a profile.
    expect(BUILTIN_DEFAULTS.serverConfirm).toBe('proceed');
    // A measurement never turns workspace trust on or confirms a plaintext file without being told to.
    for (const id of ['workspaceTrustOff', 'cloneFolderTrusted', 'cloneEditorConfig'] as const) expect(BUILTIN_DEFAULTS[id]).toBe('dismiss');
  });
});

describe('accounts', () => {
  const file = { dev1: { server: 'http://127.0.0.1:8080', email: 'dev1@example.com', password: 'pw-secret', totpSecret: 'GEZDGNBV' } };

  it('reads one account by name', () => {
    expect(parseAccount(file, 'dev1')).toEqual(file.dev1);
  });

  it('errors never contain account values', () => {
    for (const [raw, name] of [
      [file, 'dev2'],
      [{ dev1: { ...file.dev1, password: '' } }, 'dev1'],
      [{ dev1: 'dev1@example.com' }, 'dev1'],
      [file, 'bad name'],
    ] as const) {
      expect(() => parseAccount(raw, name)).toThrow(/^account (not found|malformed)$/);
    }
  });
});

describe('globalState summaries', () => {
  it('counts the state-keys families and the dev keys, nothing else', () => {
    const keys = [
      activeKey('sbuild-0123456789ab'),
      noticeKey('D:\\src\\secret-project'),
      noticeKey('D:\\src\\other'),
      noticeCountsKey('D:\\src\\other'),
      detectNoticeKey('D:\\src\\secret-project'),
      installAttemptsKey('sbuild-0123456789ab'),
      'sbuild.dev/progress',
      'unrelated',
    ];
    expect(countStateFamilies(keys)).toEqual({ active: 1, notice: 2, noticeCounts: 1, detected: 1, installAttempts: 1, dev: 1 });
  });
});

describe('summarizePing', () => {
  it('keeps counts and flags only, including ignoredSkipped', () => {
    expect(summarizePing({ pendingVersions: [2, 3], issues: 1, engineStopped: false, ignoredSkipped: 4 })).toEqual({
      answered: true,
      pendingVersions: 2,
      issues: 1,
      engineStopped: false,
      ignoredSkipped: 4,
    });
    expect(summarizePing(undefined)).toEqual({ answered: false });
    expect(summarizePing({ pendingVersions: 'x', issues: 'y', engineStopped: 1, ignoredSkipped: 'z' } as never)).toEqual({
      answered: true,
      pendingVersions: 'n/a',
      issues: 'n/a',
      engineStopped: 'n/a',
      ignoredSkipped: 'n/a',
    });
  });
});

describe('countHostFiles', () => {
  it('counts files per header DEK version without names', () => {
    expect(countHostFiles([1, 2, 1, undefined, 1])).toEqual({ files: 5, unparsed: 1, byVersion: [{ version: 1, files: 3 }, { version: 2, files: 1 }] });
    expect(countHostFiles([])).toEqual({ files: 0, unparsed: 0, byVersion: [] });
  });
});

describe('isCopyOf', () => {
  it('matches <name>.sbuild-<kind>-* next to the file only', () => {
    expect(isCopyOf('a.go', 'a.go.sbuild-conflict-20261103T010203Z', 'conflict')).toBe(true);
    expect(isCopyOf('a.go', 'a.go.sbuild-draft-20261103T010203Z-1', 'draft')).toBe(true);
    expect(isCopyOf('a.go', 'a.go.sbuild-draft-20261103T010203Z', 'conflict')).toBe(false);
    expect(isCopyOf('a.go', 'b.go.sbuild-draft-x', 'draft')).toBe(false);
    expect(isCopyOf('a.go', 'a.go', 'draft')).toBe(false);
  });
});

const ENC = 'a'.repeat(28);

describe('M2-B3 harness steps', () => {
  const at = (fn: () => unknown) => {
    try {
      fn();
    } catch (err) {
      return err instanceof QueueError ? err.at : 'other';
    }
    return 'ok';
  };

  it('parses the rekey and import steps and the import folder', () => {
    const q = parseQueue({
      runId: 'b3',
      importSource: 'C:\\measure\\src',
      steps: [
        { step: 'command', id: 'sbuild.rekey' },
        { step: 'command', id: 'sbuild.importCode', answers: { importConfirm: 'import' } },
        { step: 'repoVersions', window: 'container' },
        { step: 'openFile', path: 'a/b.go' },
        { step: 'treeDigest', root: 'importSource', exclude: ['.git', '.env', 'build'] },
        { step: 'treeDigest', root: 'workspace' },
        { step: 'waitFor', condition: { kind: 'fileMatchesCanary', dir: 'notes' }, timeoutMs: 1000 },
        { step: 'waitFor', condition: { kind: 'docMatchesDisk', path: 'a/b.go' }, timeoutMs: 1000 },
        { step: 'secretScan', values: ['canary', 'importSource'], targets: [{ kind: 'path', label: 'logs', path: 'C:\\e2e\\logs' }] },
      ],
    });
    expect(q.importSource).toBe('C:\\measure\\src');
    expect(q.steps.map((s) => s.step)).toEqual([
      'command',
      'command',
      'repoVersions',
      'openFile',
      'treeDigest',
      'treeDigest',
      'waitFor',
      'waitFor',
      'secretScan',
    ]);
    expect(q.steps[4]).toEqual({ step: 'treeDigest', root: 'importSource', exclude: ['.git', '.env', 'build'] });
    expect(q.steps[5]).toEqual({ step: 'treeDigest', root: 'workspace' });
    expect(q.steps[6]).toEqual({ step: 'waitFor', condition: { kind: 'fileMatchesCanary', dir: 'notes' }, timeoutMs: 1000 });
  });

  it('rejects a command id, a tree root, and a canary condition that is not exactly one of path or dir', () => {
    const one = (s: Record<string, unknown>) => at(() => parseQueue({ runId: 'x', steps: [s] }));
    expect(one({ step: 'command', id: 'sbuild.stopEditing' })).toBe('steps.0.id');
    expect(one({ step: 'command' })).toBe('steps.0.id');
    expect(one({ step: 'repoVersions', path: 'a' })).toBe('steps.0.path');
    expect(one({ step: 'openFile', path: '../x' })).toBe('steps.0.path');
    expect(one({ step: 'treeDigest', root: 'clone' })).toBe('steps.0.root');
    expect(one({ step: 'treeDigest', root: 'workspace', exclude: ['../x'] })).toBe('steps.0.exclude');
    expect(one({ step: 'waitFor', condition: { kind: 'fileMatchesCanary', path: 'a', dir: 'b' }, timeoutMs: 1 })).toBe('steps.0.condition.dir');
    expect(one({ step: 'waitFor', condition: { kind: 'fileMatchesCanary' }, timeoutMs: 1 })).toBe('steps.0.condition.path');
    expect(one({ step: 'waitFor', condition: { kind: 'docMatchesDisk', path: '/a' }, timeoutMs: 1 })).toBe('steps.0.condition.path');
    expect(at(() => parseQueue({ runId: 'x', importSource: 'relative', steps: [] }))).toBe('root.importSource');
    expect(at(() => parseQueue({ runId: 'x', steps: [{ step: 'secretScan', values: ['import'], targets: [{ kind: 'path', label: 'a', path: '/a' }] }] }))).toBe(
      'steps.0.values',
    );
  });

  it('hashes a file tree independent of input order and excludes a directory without eating its prefix', () => {
    const sha = 'ab'.repeat(32);
    const first = treeDigest([
      { path: 'b', size: 1, sha256: sha },
      { path: 'a', size: 2, sha256: sha },
    ]);
    const second = treeDigest([
      { path: 'a', size: 2, sha256: sha },
      { path: 'b', size: 1, sha256: sha },
    ]);
    expect(first).toEqual(second);
    expect(first.files).toBe(2);
    // SHA-256 of the two lines, and of nothing.
    expect(first.digest).toBe('e28377afd10043e16364ca1e899e2047a5706332274af523b6873d177eabad90');
    expect(treeDigest([])).toEqual({ files: 0, digest: 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855' });
    expect(excludedBy('build/a', ['build'])).toBe(true);
    expect(excludedBy('build', ['build'])).toBe(true);
    expect(excludedBy('builder', ['build'])).toBe(false);
    expect(excludedBy('.env', ['.git', '.env', 'build'])).toBe(true);
  });

  it('counts plain path segments and header versions without names', () => {
    expect(pathHasPlainSegment('plain.txt')).toBe(true);
    expect(pathHasPlainSegment(`${ENC}/${ENC}`)).toBe(false);
    expect(pathHasPlainSegment(`${ENC}/Plain`)).toBe(true);
    expect(pathHasPlainSegment('a'.repeat(27))).toBe(true);
    expect(
      summarizeRepoVersions([
        { plain: false, version: 2, otherProject: false },
        { plain: true, version: undefined, otherProject: false },
        { plain: false, version: 1, otherProject: true },
        { plain: false, version: 2, otherProject: false },
      ]),
    ).toEqual({
      files: 4,
      byVersion: [
        { version: 1, files: 1 },
        { version: 2, files: 2 },
      ],
      otherProject: 1,
      unreadable: 1,
      plainNames: 1,
    });
  });
});

describe('parseJsonText', () => {
  it('accepts files with and without a leading UTF-8 BOM (PowerShell 5.1 writes one)', () => {
    const text = JSON.stringify(STEP6);
    expect(parseQueue(parseJsonText(`\uFEFF${text}`))).toEqual(parseQueue(parseJsonText(text)));
    expect(parseJsonText('\uFEFF{"dev1":1}')).toEqual({ dev1: 1 });
  });

  it('strips only one leading BOM and still rejects malformed JSON', () => {
    expect(() => parseJsonText('\uFEFF\uFEFF{}')).toThrow(SyntaxError);
    expect(() => parseJsonText('{} \uFEFF')).toThrow(SyntaxError);
    expect(() => parseJsonText('')).toThrow(SyntaxError);
  });
});

describe('M2-B4 harness steps', () => {
  const at = (fn: () => unknown) => {
    try {
      fn();
    } catch (err) {
      return err instanceof QueueError ? err.at : 'other';
    }
    return 'ok';
  };
  const one = (s: Record<string, unknown>) => at(() => parseQueue({ runId: 'x', steps: [s] }));

  it('parses the chapter 10 item 4 steps, the status bar step and the notification condition', () => {
    const q = parseQueue({
      runId: 'b4',
      steps: [
        { step: 'canaryWrite', dir: 'leak', suffix: '.go' },
        { step: 'canaryOpen', dir: 'leak', suffix: '.go' },
        { step: 'canaryOpen' },
        { step: 'searchCanary' },
        { step: 'searchCanary', waitMs: 5000 },
        { step: 'searchCount', matches: 2, files: 2, timeoutMs: 60000 },
        { step: 'quickOpenCanary', waitMs: 0 },
        { step: 'statusBar', window: 'container' },
        { step: 'waitFor', condition: { kind: 'messageShown', id: 'importDone' }, timeoutMs: 1000 },
      ],
    });
    expect(q.steps).toEqual([
      { step: 'canaryWrite', dir: 'leak', suffix: '.go' },
      { step: 'canaryOpen', dir: 'leak', suffix: '.go' },
      { step: 'canaryOpen' },
      { step: 'searchCanary' },
      { step: 'searchCanary', waitMs: 5000 },
      { step: 'searchCount', matches: 2, files: 2, timeoutMs: 60000 },
      { step: 'quickOpenCanary', waitMs: 0 },
      { step: 'statusBar', window: 'container' },
      { step: 'waitFor', condition: { kind: 'messageShown', id: 'importDone' }, timeoutMs: 1000 },
    ]);
  });

  it('rejects other suffixes, wait times out of range, unknown notification ids and values in the queue', () => {
    expect(one({ step: 'canaryWrite', suffix: '.exe' })).toBe('steps.0.suffix');
    expect(one({ step: 'canaryOpen', suffix: 'go' })).toBe('steps.0.suffix');
    expect(one({ step: 'canaryOpen', dir: '../x' })).toBe('steps.0.dir');
    expect(one({ step: 'searchCanary', waitMs: -1 })).toBe('steps.0.waitMs');
    expect(one({ step: 'quickOpenCanary', waitMs: 60_001 })).toBe('steps.0.waitMs');
    expect(one({ step: 'searchCanary', query: 'secret' })).toBe('steps.0.query');
    expect(one({ step: 'searchCount', matches: 1, files: 1, timeoutMs: 1000, query: 'secret' })).toBe('steps.0.query');
    expect(one({ step: 'searchCount', matches: -1, files: 1, timeoutMs: 1000 })).toBe('steps.0.matches');
    expect(one({ step: 'searchCount', matches: 1, timeoutMs: 1000 })).toBe('steps.0.files');
    expect(one({ step: 'searchCount', matches: 1, files: 1 })).toBe('steps.0.timeoutMs');
    expect(one({ step: 'quickOpenCanary', name: 'secret' })).toBe('steps.0.name');
    expect(one({ step: 'statusBar', text: 'x' })).toBe('steps.0.text');
    expect(one({ step: 'waitFor', condition: { kind: 'messageShown', id: 'noSuchMessage' }, timeoutMs: 1 })).toBe('steps.0.condition.id');
    expect(one({ step: 'waitFor', condition: { kind: 'messageShown' }, timeoutMs: 1 })).toBe('steps.0.condition.id');
    expect(MESSAGE_IDS).toContain('importDone');
  });
});

describe('M3-B dev images in the queue', () => {
  it('startEditing takes devImage rust and still rejects an unknown language', () => {
    expect(parseQueue({ runId: 'x', steps: [{ step: 'startEditing', devImage: 'rust' }] }).steps[0]).toEqual({ step: 'startEditing', devImage: 'rust' });
    expect(at(() => parseQueue({ runId: 'x', steps: [{ step: 'startEditing', devImage: 'cobol' }] }))).toBe('steps.0.devImage');
  });
});

describe('M3-B harness steps (Task 9)', () => {
  const one = (step: Record<string, unknown>) => parseQueue({ runId: 'x', steps: [step] }).steps[0];
  const bad = (step: Record<string, unknown>) => at(() => parseQueue({ runId: 'x', steps: [step] }));

  it('channelCanary is distinct per channel and stable per input', () => {
    const c = 'a'.repeat(48);
    const t = channelCanary(c, 'terminal');
    expect(t).toBe(channelCanary(c, 'terminal'));
    expect(new Set([t, channelCanary(c, 'test'), channelCanary(c, 'debug')]).size).toBe(3);
    expect(t).toMatch(/^ct_[0-9a-f]{32}$/);
    expect(channelCanary(c, 'test')).toMatch(/^ct_[0-9a-f]{32}$/);
    expect(channelCanary(c, 'debug')).toMatch(/^cd_[0-9a-f]{32}$/);
    expect(channelCanary('b'.repeat(48), 'terminal')).not.toBe(t);
    expect(t).not.toContain(c);
  });

  it('canaryFixture accepts the built-in languages only', () => {
    for (const lang of ['go', 'python', 'rust', 'node', 'cpp', 'java', 'csharp']) expect(one({ step: 'canaryFixture', lang, dir: 'proj' })).toEqual({ step: 'canaryFixture', lang, dir: 'proj' });
    expect(bad({ step: 'canaryFixture', lang: 'cobol', dir: 'proj' })).toBe('steps.0.lang');
    expect(bad({ step: 'canaryFixture', lang: 'go', dir: '../x' })).toBe('steps.0.dir');
  });

  it('containerCheck takes a fixed stdin value only and refuses bad argv', () => {
    expect(one({ step: 'containerCheck', label: 'git-email', argv: ['sh', '-c', 'read -r e; true'], stdin: 'gitEmail', expectExit: 1 })).toEqual({
      step: 'containerCheck',
      label: 'git-email',
      argv: ['sh', '-c', 'read -r e; true'],
      stdin: 'gitEmail',
      expectExit: 1,
    });
    for (const stdin of ['canary', 'canaryTerminal', 'canaryTest', 'canaryDebug']) expect(one({ step: 'containerCheck', label: 'x', argv: ['true'], stdin, expectExit: 0 })).toMatchObject({ stdin });
    expect(bad({ step: 'containerCheck', label: 'x', argv: ['true'], stdin: 'password', expectExit: 0 })).toBe('steps.0.stdin');
    expect(bad({ step: 'containerCheck', label: 'x', argv: [], expectExit: 0 })).toBe('steps.0.argv');
    expect(bad({ step: 'containerCheck', label: 'x', argv: [''], expectExit: 0 })).toBe('steps.0.argv');
    expect(bad({ step: 'containerCheck', label: 'x', argv: ['a\u0000b'], expectExit: 0 })).toBe('steps.0.argv');
    expect(bad({ step: 'containerCheck', label: 'bad label!', argv: ['true'], expectExit: 0 })).toBe('steps.0.label');
    expect(bad({ step: 'containerCheck', label: 'x', argv: ['true'], expectExit: 256 })).toBe('steps.0.expectExit');
  });

  // M5-B3 Task 4: a docker command run on the host (the Maven cache volume is seen from outside the container).
  it('hostCheck runs docker only and takes the canary values containerCheck takes for files', () => {
    const argv = ['docker', 'run', '--rm', '-v', 'sbuild-devcache-0123abcd-maven:/v:ro', 'img', 'sh', '-c', 'true'];
    expect(one({ step: 'hostCheck', label: 'maven-volume', argv, stdin: 'canary', expectExit: 1, timeoutMs: 120000 })).toEqual({
      step: 'hostCheck',
      label: 'maven-volume',
      argv,
      stdin: 'canary',
      expectExit: 1,
      timeoutMs: 120000,
    });
    expect(one({ step: 'hostCheck', label: 'x', argv: ['docker', 'version'], stdin: 'canaryTest', expectExit: 0 })).toMatchObject({ stdin: 'canaryTest' });
    expect(one({ step: 'hostCheck', window: 'container', continueOnFail: true, label: 'x', argv: ['docker', 'a'.repeat(8192)], expectExit: 0 })).toEqual({
      step: 'hostCheck',
      window: 'container',
      continueOnFail: true,
      label: 'x',
      argv: ['docker', 'a'.repeat(8192)],
      expectExit: 0,
    });
    expect(bad({ step: 'hostCheck', label: 'x', argv: ['sh', '-c', 'true'], expectExit: 0 })).toBe('steps.0.argv');
    expect(bad({ step: 'hostCheck', label: 'x', argv: ['docker.exe', 'version'], expectExit: 0 })).toBe('steps.0.argv');
    expect(bad({ step: 'hostCheck', label: 'x', argv: [], expectExit: 0 })).toBe('steps.0.argv');
    expect(bad({ step: 'hostCheck', label: 'x', argv: ['docker', ...Array.from({ length: 64 }, () => 'a')], expectExit: 0 })).toBe('steps.0.argv');
    expect(bad({ step: 'hostCheck', label: 'x', argv: ['docker', 'a'.repeat(8193)], expectExit: 0 })).toBe('steps.0.argv');
    expect(bad({ step: 'hostCheck', label: 'x', argv: ['docker', 'a\u0000b'], expectExit: 0 })).toBe('steps.0.argv');
    for (const stdin of ['canaryTerminal', 'canaryDebug', 'gitEmail', 'password']) expect(bad({ step: 'hostCheck', label: 'x', argv: ['docker'], stdin, expectExit: 0 })).toBe('steps.0.stdin');
    expect(bad({ step: 'hostCheck', label: 'x', argv: ['docker'], expectExit: 0, cwd: '/' })).toBe('steps.0.cwd');
    expect(bad({ step: 'hostCheck', label: 'bad label!', argv: ['docker'], expectExit: 0 })).toBe('steps.0.label');
  });

  // The plan's B4 harness row: timeoutMs is optional with a default of 600000 (a `docker run` may pull its image first).
  it('hostCheck waits 600 seconds when the step names no timeout', () => {
    expect(HOST_CHECK_TIMEOUT_MS).toBe(600_000);
  });

  it('debug, test, task, port and size steps validate their fields', () => {
    expect(one({ step: 'debugRun', config: 'm3b-go', file: 'proj/main.go', line: 12, variable: 'answer', expect: '42', timeoutMs: 240000 })).toMatchObject({ step: 'debugRun', line: 12 });
    expect(bad({ step: 'debugRun', config: 'm3b-go', file: 'proj/main.go', line: 0, variable: 'answer', expect: '42', timeoutMs: 240000 })).toBe('steps.0.line');
    expect(bad({ step: 'debugRun', config: 'm3b-go', file: 'proj/main.go', line: 1, variable: 'a-b', expect: '42', timeoutMs: 240000 })).toBe('steps.0.variable');
    expect(one({ step: 'debugInputs', config: 'm3b-py', file: 'proj/main.py', line: 3, timeoutMs: 240000 })).toMatchObject({ step: 'debugInputs' });
    expect(one({ step: 'runTests', discoverMs: 15000, timeoutMs: 180000 })).toEqual({ step: 'runTests', discoverMs: 15000, timeoutMs: 180000 });
    expect(one({ step: 'runTask', label: 'm3b-print', timeoutMs: 60000 })).toEqual({ step: 'runTask', label: 'm3b-print', timeoutMs: 60000 });
    expect(one({ step: 'terminalCanary', cwd: 'proj' })).toEqual({ step: 'terminalCanary', cwd: 'proj' });
    expect(one({ step: 'portCheck', port: 8765, timeoutMs: 60000 })).toEqual({ step: 'portCheck', port: 8765, timeoutMs: 60000 });
    expect(bad({ step: 'portCheck', port: 70000, timeoutMs: 60000 })).toBe('steps.0.port');
    expect(one({ step: 'portCheck', port: 8766, timeoutMs: 60000, expectBody: 'm3b-v1' })).toEqual({
      step: 'portCheck',
      port: 8766,
      timeoutMs: 60000,
      expectBody: 'm3b-v1',
    });
    // Only a fixture marker: no canary shape, no free text (M5-A plan).
    for (const expectBody of ['', 'm3b-', 'm3b-' + 'a'.repeat(17), 'M3B-V1', 'm3b_v1', 'ct_' + '0'.repeat(32), 'sbuild-canary-' + '0'.repeat(24), 1]) {
      expect(bad({ step: 'portCheck', port: 8766, timeoutMs: 60000, expectBody })).toBe('steps.0.expectBody');
    }
    expect(bad({ step: 'portCheck', port: 8766, timeoutMs: 60000, body: 'm3b-v1' })).toBe('steps.0.body');
    expect(one({ step: 'workspaceBytes', expect: 3221225472 })).toEqual({ step: 'workspaceBytes', expect: 3221225472 });
    expect(bad({ step: 'workspaceBytes', expect: 0 })).toBe('steps.0.expect');
  });

  it('secretScan takes the channel canaries and .rs canary files', () => {
    const q = one({ step: 'secretScan', values: ['canaryTerminal', 'canaryTest', 'canaryDebug'], targets: [{ kind: 'profile', label: 'p', dir: 'logs' }] });
    expect(q).toMatchObject({ values: ['canaryTerminal', 'canaryTest', 'canaryDebug'] });
    expect(one({ step: 'canaryWrite', suffix: '.rs' })).toEqual({ step: 'canaryWrite', suffix: '.rs' });
  });
});

describe('M3-B harness helpers (Task 9)', () => {
  const test = 'ct_' + '1'.repeat(32);
  const terminal = 'ct_' + '2'.repeat(32);

  it('fixtureFiles names a failing test after canaryTest and hides canaryTerminal in base64', () => {
    for (const [lang, dir, testFile] of [
      ['go', 'canary', 'canary/canary_test.go'],
      ['python', 'tests', 'tests/test_canary.py'],
      ['rust', 'tests', 'tests/canary.rs'],
    ] as const) {
      const files = fixtureFiles(lang, dir, test, terminal);
      const byPath = new Map(files.map((f) => [f.path, f.content]));
      const t = byPath.get(testFile) ?? '';
      // The test name and the failure text both carry the test canary.
      expect(t.split(test).length - 1).toBeGreaterThanOrEqual(2);
      expect(t).not.toContain(terminal);
      const b64 = byPath.get('terminal-canary.b64') ?? '';
      expect(Buffer.from(b64, 'base64').toString('utf8')).toBe(`${terminal}\n`);
      for (const f of files) expect(f.content).not.toContain(terminal);
    }
    expect(fixtureFiles('go', 'canary', test, terminal).map((f) => f.path)).toContain('canary/canary.go');
  });

  it('fixtureFiles writes the same files for each language (M5-A Task 2 keeps them)', () => {
    const b64 = { path: 'terminal-canary.b64', content: `${Buffer.from(`${terminal}\n`, 'utf8').toString('base64')}\n` };
    expect(fixtureFiles('go', 'canary', test, terminal)).toEqual([
      b64,
      { path: 'canary/canary.go', content: 'package canary\n' },
      {
        path: 'canary/canary_test.go',
        content: `package canary\n\nimport "testing"\n\nfunc Test_${test}(t *testing.T) {\n\tt.Fatal("${test}")\n}\n`,
      },
    ]);
    expect(fixtureFiles('python', 'tests', test, terminal)).toEqual([
      b64,
      { path: 'tests/test_canary.py', content: `def test_${test}():\n    assert False, "${test}"\n` },
    ]);
    expect(fixtureFiles('rust', 'tests', test, terminal)).toEqual([
      b64,
      { path: 'tests/canary.rs', content: `#[test]\nfn ${test}() {\n    panic!("${test}");\n}\n` },
    ]);
  });

  it('the node canary is a failing Vitest test', () => {
    expect(fixtureFiles('node', 'tests', 'cX', 't')[1]).toEqual({
      path: 'tests/canary.test.ts',
      content: "import { test } from 'vitest';\n\ntest('cX', () => {\n  throw new Error('cX');\n});\n",
    });
  });

  it('the cpp canary is a failing GoogleTest test', () => {
    expect(fixtureFiles('cpp', 'tests', 'cX', 't')[1]).toEqual({
      path: 'tests/canary_test.cpp',
      content: '#include <gtest/gtest.h>\n\nTEST(Canary, cX) {\n  FAIL() << "cX";\n}\n',
    });
  });

  it('the java canary is a failing JUnit 5 test in package m3b', () => {
    expect(fixtureFiles('java', 'src/test/java/m3b', 'cX', 't')[1]).toEqual({
      path: 'src/test/java/m3b/CanaryTest.java',
      content:
        'package m3b;\n\nimport static org.junit.jupiter.api.Assertions.fail;\n\nimport org.junit.jupiter.api.Test;\n\n' +
        'class CanaryTest {\n  @Test\n  void cX() {\n    fail("cX");\n  }\n}\n',
    });
  });

  it('the csharp canary is a failing xUnit test in namespace M3b.Tests', () => {
    // M5 language design 3.8: `Fact` and `Assert` come from the test project's `<Using Include="Xunit" />`.
    expect(fixtureFiles('csharp', 'test', 'cX', 't')[1]).toEqual({
      path: 'test/Canary.cs',
      content: 'namespace M3b.Tests;\n\npublic class Canary\n{\n    [Fact]\n    public void cX() => Assert.Fail("cX");\n}\n',
    });
  });

  it('CANARY_SUFFIXES are the fixture languages in source order, then .txt', () => {
    expect(CANARY_SUFFIXES).toEqual(['.go', '.py', '.rs', '.ts', '.cpp', '.java', '.cs', '.txt']);
    expect(CANARY_SUFFIXES).toEqual([...BUILTIN_DEV_IMAGES.map((id) => CANARY_FIXTURES[id].suffix), '.txt']);
    expect(FIXTURE_LANGS).toEqual(BUILTIN_DEV_IMAGES);
  });

  it('parseDfSize reads the size column of df --output=size', () => {
    expect(parseDfSize('     1B-blocks\n    3221225472\n')).toBe(3221225472);
    expect(parseDfSize('1B-blocks\n')).toBeUndefined();
    expect(parseDfSize('')).toBeUndefined();
    expect(parseDfSize('1B-blocks\nabc\n')).toBeUndefined();
  });

  it('boundPortCount counts only ports with host bindings', () => {
    expect(boundPortCount('{}')).toBe(0);
    expect(boundPortCount('null')).toBe(0);
    expect(boundPortCount('{"8080/tcp":null}')).toBe(0);
    expect(boundPortCount('{"8080/tcp":[]}')).toBe(0);
    expect(boundPortCount('{"8080/tcp":[{"HostIp":"0.0.0.0","HostPort":"8080"}],"9/udp":null}')).toBe(1);
    expect(boundPortCount('not json')).toBeUndefined();
    expect(boundPortCount('[1]')).toBeUndefined();
    expect(boundPortCount(undefined)).toBeUndefined();
  });

  // M3-B Task 10: testing.runAll runs only the tests the editor has already found, so a run record can hold no test.
  // The Rust and Go runs wrote records with no items, and the step still passed.
  it('testResultCounts counts the items of a stored test run and their own outcomes', () => {
    const item = (state: unknown) => ({ item: { extId: 'x' }, tasks: [{ state }], ownComputedState: state, computedState: state });
    expect(testResultCounts({ id: 'r', completedAt: 1, items: [] })).toEqual({ items: 0, passed: 0, failed: 0, completed: true });
    // TestResultState: 0 unset, 3 passed, 4 failed, 5 skipped, 6 errored.
    expect(testResultCounts({ id: 'r', completedAt: 1, items: [item(3), item(4), item(6), item(0), item(5), item('3')] })).toEqual({
      items: 6,
      passed: 1,
      failed: 2,
      completed: true,
    });
    // Grok review: a record the editor has not finished (no completedAt) must not count as a finished run.
    expect(testResultCounts({ id: 'r', items: [item(1), item(2)] })).toEqual({ items: 2, passed: 0, failed: 0, completed: false });
    expect(testResultCounts({ id: 'r' })).toBeUndefined();
    expect(testResultCounts({ items: 'x' })).toBeUndefined();
    expect(testResultCounts({ items: [null] })).toBeUndefined();
    expect(testResultCounts(null)).toBeUndefined();
    expect(testResultCounts([])).toBeUndefined();
  });
});

describe('command step account (Task 9)', () => {
  it('command takes an account for the login inside sbuild.importCode', () => {
    expect(parseQueue({ runId: 'x', steps: [{ step: 'command', id: 'sbuild.importCode', account: 'dev1' }] }).steps[0]).toEqual({
      step: 'command',
      id: 'sbuild.importCode',
      account: 'dev1',
    });
    expect(parseQueue({ runId: 'x', steps: [{ step: 'command', id: 'sbuild.rekey' }] }).steps[0]).toEqual({ step: 'command', id: 'sbuild.rekey' });
    expect(at(() => parseQueue({ runId: 'x', steps: [{ step: 'command', id: 'sbuild.importCode', account: 'a b' }] }))).toBe('steps.0.account');
  });
});

// The M3-B measurement queues (scripts/e2e/m3b/queue-*.json) are templates the driver fills in. With stand-ins for
// the placeholders, each one must pass the real parser, so a typo fails here and not in a measurement run.
describe('M3-B queue templates', () => {
  const dir = join(__dirname, '..', '..', '..', 'scripts', 'e2e', 'm3b');
  const files = readdirSync(dir).filter((f) => /^queue-.*\.json$/.test(f));
  const fill = (text: string) =>
    text
      .replace(/"\{\{file:[a-z0-9.-]+\}\}"/g, JSON.stringify('true'))
      .replace(/"\{\{num:[A-Za-z]+\}\}"/g, '0')
      .replace(/\{\{projectId\}\}/g, '00000000-0000-4000-8000-000000000000')
      .replace(/\{\{(clone|repo|work|appData|localAppData|temp|fixture:[a-z0-9-]+)\}\}/g, '/m3b/stand-in')
      .replace(/\{\{[A-Za-z]+(:[a-z]+)?\}\}/g, 'x');

  it('there are templates', () => {
    expect(files.length).toBeGreaterThanOrEqual(6);
    for (const name of ['e1', 'e2', 'e3', 'e4', 'e4-large']) expect(files).toContain(`queue-se-${name}.json`);
  });
  for (const f of files) {
    it(`${f} parses`, () => {
      const q = parseQueue(JSON.parse(fill(readFileSync(join(dir, f), 'utf8'))));
      expect(q.steps.length).toBeGreaterThan(0);
    });
  }
});

// Session end Task 12 runs E1 and E4 with the build before Task 2 as well, whose harness knows none of Task 11's steps.
describe('session end queues', () => {
  const dir = join(__dirname, '..', '..', '..', 'scripts', 'e2e', 'm3b');
  const steps = (name: string) => (JSON.parse(readFileSync(join(dir, `queue-se-${name}.json`), 'utf8')) as { steps: Record<string, unknown>[] }).steps;
  for (const name of ['e1', 'e4', 'e4-large']) {
    it(`${name} uses only what an older build's harness reads`, () => {
      for (const s of steps(name)) {
        expect(s.step).not.toBe('countText');
        expect(Object.keys(s)).not.toContain('again');
        expect(Object.keys(s)).not.toContain('expectKept');
      }
    });
  }
  it('e3 waits for its end in whichever window is there', () => {
    const wait = steps('e3').find((s) => (s.condition as { kind?: string } | undefined)?.kind === 'messageShown');
    expect(wait).toMatchObject({ condition: { id: 'endNotice.revoked' } });
    expect(wait).not.toHaveProperty('window');
  });
});

// Phase-1 verdict (W9.2): condition 4 (a) is go-to-definition and error display in both editors for every language.
// Go, Python and Rust were never measured with languageCheck. Each queue writes a file with an error, checks it, and
// deletes it before the tests run. No test run and no debug run sees the broken file, except a debug run marked
// continueOnFail on purpose (Java, M5-B3 "Java 설정": debugging must work while a compile error exists). That the file
// really holds an error is measured, not tested here: languageCheck fails without an Error diagnostic.
describe('language checks in the language queues', () => {
  const dir = join(__dirname, '..', '..', '..', 'scripts', 'e2e', 'm3b');
  type QStep = {
    step: string;
    path?: string;
    content?: string;
    definition?: { line: number; character: number };
    diagnostics?: boolean;
    continueOnFail?: boolean;
  };
  for (const lang of ['go', 'python', 'rust', 'node', 'cpp', 'java', 'csharp']) {
    it(`queue-${lang}.json checks definition and errors on a file it writes and deletes before runTests`, () => {
      const steps = (JSON.parse(readFileSync(join(dir, `queue-${lang}.json`), 'utf8')) as { steps: QStep[] }).steps;
      const runTests = steps.findIndex((s) => s.step === 'runTests');
      const checks = steps.map((s, i) => ({ s, i })).filter(({ s }) => s.step === 'languageCheck');
      expect(checks.length).toBeGreaterThan(0);
      for (const { s, i } of checks) {
        expect(s.diagnostics).toBe(true);
        const written = steps.findIndex((t) => t.step === 'writeFile' && t.path === s.path);
        const deleted = steps.findIndex((t) => t.step === 'deleteFile' && t.path === s.path);
        expect(written).toBeGreaterThanOrEqual(0);
        expect(written).toBeLessThan(i);
        expect(deleted).toBeGreaterThan(i);
        expect(deleted).toBeLessThan(runTests);
        // The definition position (0-based) falls on an identifier of the written content.
        const line = (steps[written]?.content ?? '').split('\n')[s.definition?.line ?? -1] ?? '';
        expect(line.charAt(s.definition?.character ?? -1)).toMatch(/[A-Za-z_]/);
        const between = steps.slice(written + 1, deleted);
        expect(between.filter((t) => t.step === 'runTests')).toEqual([]);
        expect(between.filter((t) => t.step === 'debugRun' && t.continueOnFail !== true)).toEqual([]);
      }
    });
  }
});

// M5-B2 e2e: WSL wrote container crash dumps to %TEMP%\wsl-crashes; one held a canary, others did not. B3 fails on any
// file there since the measurement start, of any size, canary or not.
describe('B3 crash dump check', () => {
  it('queue-scan.json caps new files in %TEMP%\\wsl-crashes at 0 without a size skip', () => {
    const dir = join(__dirname, '..', '..', '..', 'scripts', 'e2e', 'm3b');
    const queue = JSON.parse(readFileSync(join(dir, 'queue-scan.json'), 'utf8')) as { steps: { targets?: Record<string, unknown>[] }[] };
    const target = queue.steps[0]?.targets?.find((t) => t.label === 'wsl-crashes');
    expect(target).toEqual({
      kind: 'path',
      label: 'wsl-crashes',
      path: '{{temp}}/wsl-crashes',
      options: { modifiedSinceMs: '{{num:sinceMs}}', maxFiles: 0 },
    });
  });
});

// A label the log's filter takes for a token is logged as [redacted], and the run no longer says which check failed.
describe('queue labels in the dev log', () => {
  const e2e = join(__dirname, '..', '..', '..', 'scripts', 'e2e');
  for (const dir of ['m3b', 'm4', 'm9', 'm10', 'm11', 'm13']) {
    it(`${dir}: every step and scan label is logged as itself`, () => {
      const files = readdirSync(join(e2e, dir)).filter((f) => /^queue-.*\.json$/.test(f));
      expect(files.length).toBeGreaterThan(0);
      for (const f of files) {
        const { steps } = JSON.parse(readFileSync(join(e2e, dir, f), 'utf8')) as { steps: { label?: string; targets?: { label: string }[] }[] };
        for (const label of steps.flatMap((s) => [s.label, ...(s.targets ?? []).map((t) => t.label)]).filter((l) => l !== undefined)) {
          expect(redactRecord({ label }), `${f} ${label}`).toEqual({ label });
        }
      }
    });
  }
});

// Agent host forwarding plan, Task 2: B6 also fails on VS Code's agent host paths (exit 4). `ls a b && exit` only
// trips when every path exists, so each path is tested on its own in a glob loop.
describe('B6 host forwarding checks', () => {
  const dir = join(__dirname, '..', '..', '..', 'scripts', 'e2e', 'm3b');
  for (const lang of ['go', 'python', 'rust', 'node', 'cpp', 'java', 'csharp']) {
    for (const label of ['b6-no-host-forwarding-first', 'b6-no-host-forwarding']) {
      it(`${lang}: ${label} checks the agent host paths and each path on its own`, () => {
        const queue = JSON.parse(readFileSync(join(dir, `queue-${lang}.json`), 'utf8')) as { steps: { label?: string; argv?: string[] }[] };
        const step = queue.steps.find((s) => s.label === label);
        const script = step?.argv?.[2] ?? '';
        expect(script).toContain('[ -S "$v" ] && exit 1;');
        expect(script).toContain('for p in /root/.gnupg/S.* /root/.docker/config.json; do if [ -e "$p" ] || [ -L "$p" ]; then exit 2; fi; done;');
        expect(script).toContain('for p in /tmp/vscode-ah-*; do if [ -e "$p" ] || [ -L "$p" ]; then exit 4; fi; done;');
        expect(script.indexOf('exit 4')).toBeGreaterThan(script.indexOf('exit 3'));
        expect(script).not.toMatch(/\bls\b[^;]*&& exit/);
      });
    }
  }
});

// M5-A Task 5 (design 2.6, 6.4): each M3-B fixture runs a server under a watch task. After the last scan, the queue
// starts it, sees v1 on the forwarded port, saves v2 into the marker file and sees v2.
describe('M5-A hot reload fixtures', () => {
  const e2e = join(__dirname, '..', '..', '..', 'scripts', 'e2e');
  const fill = (text: string) =>
    text
      .replace(/"\{\{file:[a-z0-9.-]+\}\}"/g, JSON.stringify('true'))
      .replace(/"\{\{num:[A-Za-z]+\}\}"/g, '0')
      .replace(/\{\{projectId\}\}/g, '00000000-0000-4000-8000-000000000000')
      .replace(/\{\{(clone|repo|work|appData|localAppData|temp|fixture:[a-z0-9-]+)\}\}/g, '/m3b/stand-in')
      .replace(/\{\{[A-Za-z]+(:[a-z]+)?\}\}/g, 'x');
  // `watch`: the task command's prefix for the languages that watch with the shared script, and the whole command
  // for those with their own event-based watch (M5 language design 3.8, M5-B1 plan).
  const SHELL_WATCH = 'sh .vscode/m3b-watch.sh ';
  const cases = [
    { lang: 'go', port: 8767, marker: 'cmd/serve/marker.go', watch: SHELL_WATCH },
    { lang: 'python', port: 8766, marker: 'm3b_marker.py', watch: SHELL_WATCH },
    { lang: 'rust', port: 8768, marker: 'src/bin/m3b-serve/marker.rs', watch: SHELL_WATCH },
    { lang: 'node', port: 8769, marker: 'src/m3b-marker.ts', watch: 'node --watch src/m3b-serve.ts' },
    { lang: 'cpp', port: 8770, marker: 'src/m3b_marker.h', watch: SHELL_WATCH },
    { lang: 'java', port: 8771, marker: 'src/main/java/m3b/serve/Marker.java', watch: SHELL_WATCH },
    { lang: 'csharp', port: 8772, marker: 'serve/Marker.cs', watch: 'dotnet watch --project serve run' },
  ] as const;

  for (const { lang, port, marker, watch: watchCommand } of cases) {
    const fixture = join(e2e, 'fixtures', 'm3b', lang);

    it(`${lang}: after the last secretScan the queue starts m3b-watch, checks v1, saves v2 and checks v2`, () => {
      const { steps } = parseQueue(JSON.parse(fill(readFileSync(join(e2e, 'm3b', `queue-${lang}.json`), 'utf8'))));
      const names = steps.map((s) => s.step);
      const lastScan = names.lastIndexOf('secretScan');
      const lastStop = names.lastIndexOf('stopEditing');
      const at = steps.findIndex((s) => s.step === 'runTask' && s.label === 'm3b-watch');
      expect(at).toBeGreaterThan(lastScan);
      expect(at + 3).toBeLessThan(lastStop);
      expect(steps[at]).toMatchObject({ step: 'runTask', window: 'container', label: 'm3b-watch', detach: true });
      expect(steps[at + 1]).toMatchObject({ step: 'portCheck', window: 'container', port, expectBody: 'm3b-v1' });
      expect(steps[at + 2]).toMatchObject({ step: 'writeFile', window: 'container', path: marker });
      expect(steps[at + 3]).toMatchObject({ step: 'portCheck', window: 'container', port, expectBody: 'm3b-v2' });
      // v2 is the marker file with only the marker changed, so it builds the same way.
      const written = steps[at + 2] as { content: string };
      expect(written.content).toContain('m3b-v2');
      expect(written.content).toBe(readFileSync(join(fixture, ...marker.split('/')), 'utf8').replace('m3b-v1', 'm3b-v2'));
    });

    it(`${lang}: the fixture has the background task m3b-watch, its watch and a v1 marker file`, () => {
      const tasks = JSON.parse(readFileSync(join(fixture, '.vscode', 'tasks.json'), 'utf8')) as {
        tasks: { label: string; command: string; isBackground?: boolean }[];
      };
      const watch = tasks.tasks.find((t) => t.label === 'm3b-watch');
      expect(watch?.isBackground).toBe(true);
      if (watchCommand === SHELL_WATCH) {
        expect(watch?.command.startsWith(SHELL_WATCH)).toBe(true);
        expect(existsSync(join(fixture, '.vscode', 'm3b-watch.sh'))).toBe(true);
      } else {
        expect(watch?.command).toBe(watchCommand);
      }
      expect(readFileSync(join(fixture, ...marker.split('/')), 'utf8')).toContain('m3b-v1');
    });
  }

  // M5-B4: a change dotnet watch cannot apply in place restarts the server instead of asking in the terminal.
  it('the csharp watch restarts on rude edits', () => {
    const { tasks } = JSON.parse(readFileSync(join(e2e, 'fixtures', 'm3b', 'csharp', '.vscode', 'tasks.json'), 'utf8')) as {
      tasks: { label: string; options?: { env?: Record<string, string> } }[];
    };
    expect(tasks.find((t) => t.label === 'm3b-watch')?.options?.env?.DOTNET_WATCH_RESTART_ON_RUDE_EDIT).toBe('1');
  });

  it('the shell-watch fixtures carry the same watch script', () => {
    const shell = cases.filter(({ watch }) => watch === SHELL_WATCH);
    expect(shell.length).toBeGreaterThanOrEqual(2);
    const [first, ...rest] = shell.map(({ lang }) => readFileSync(join(e2e, 'fixtures', 'm3b', lang, '.vscode', 'm3b-watch.sh'), 'utf8'));
    for (const other of rest) expect(other).toBe(first);
  });
});

// M5-B1 plan Task 3: the Node.js measurement queue and fixture ("계획에서 정한 값", Review Focus 1 and 2).
describe('M5-B1 node queue', () => {
  const e2e = join(__dirname, '..', '..', '..', 'scripts', 'e2e');
  const fixture = join(e2e, 'fixtures', 'm3b', 'node');
  const fill = (text: string) =>
    text
      .replace(/"\{\{file:[a-z0-9.-]+\}\}"/g, JSON.stringify('true'))
      .replace(/"\{\{num:[A-Za-z]+\}\}"/g, '0')
      .replace(/\{\{projectId\}\}/g, '00000000-0000-4000-8000-000000000000')
      .replace(/\{\{(clone|repo|work|appData|localAppData|temp|fixture:[a-z0-9-]+)\}\}/g, '/m3b/stand-in')
      .replace(/\{\{[A-Za-z]+(:[a-z]+)?\}\}/g, 'x');
  // The raw template: `{{file:…}}` arguments stay as written.
  type RawStep = { step: string; window?: string; label?: string; argv?: string[]; [key: string]: unknown };
  const raw = (name: string) => (JSON.parse(readFileSync(join(e2e, 'm3b', name), 'utf8')) as { steps: RawStep[] }).steps;
  const steps = raw('queue-node.json');
  const parsed = () => parseQueue(JSON.parse(fill(readFileSync(join(e2e, 'm3b', 'queue-node.json'), 'utf8')))).steps;
  const LANG_CHECK = "import { compute } from './compute.ts';\nexport const broken: number = 'not a number';\nexport const used = compute();\n";

  it('npm ci runs before the tests, and the tests before the debugger', () => {
    const npmCi = steps.findIndex((s) => s.label === 'b8-npm-ci');
    const tests = steps.findIndex((s) => s.step === 'runTests');
    const debug = steps.findIndex((s) => s.step === 'debugRun');
    expect(npmCi).toBeGreaterThanOrEqual(0);
    expect(steps[npmCi]).toMatchObject({ step: 'containerCheck', window: 'container', argv: ['bash', '-lc', 'cd /workspace && npm ci'], expectExit: 0, timeoutMs: 1800000 });
    expect(npmCi).toBeLessThan(tests);
    expect(tests).toBeLessThan(debug);
  });

  it('(a) writes a file with a type error, checks it in the language server, sees tsserver and deletes the file, after the bundle', () => {
    const write = steps.findIndex((s) => s.step === 'writeFile' && s.path === 'src/lang-check.ts');
    const bundle = steps.findIndex((s) => s.label === 'b9-bundle-installed');
    expect(write).toBeGreaterThan(bundle);
    expect(steps[write]).toEqual({ step: 'writeFile', window: 'container', path: 'src/lang-check.ts', content: LANG_CHECK });
    expect(steps[write + 1]).toEqual({ step: 'languageCheck', window: 'container', path: 'src/lang-check.ts', definition: { line: 2, character: 20 }, diagnostics: true });
    expect(steps[write + 2]).toEqual({ step: 'containerCheck', window: 'container', label: 'a-tsserver', argv: ['pgrep', '-f', '[t]sserver'], expectExit: 0 });
    expect(steps[write + 3]).toEqual({ step: 'deleteFile', window: 'container', path: 'src/lang-check.ts' });
    // definition.character points at the first letter of `compute` on line 2 (0-based).
    expect(LANG_CHECK.split('\n')[2].indexOf('compute')).toBe(20);
  });

  it('the debugger stops on the line that sets answer, and the next line uses it', () => {
    const debug = parsed().find((s) => s.step === 'debugRun');
    const inputs = parsed().find((s) => s.step === 'debugInputs');
    expect(debug).toMatchObject({ config: 'm3b-node', file: 'src/main.ts', variable: 'answer', expect: '42' });
    // The same ceiling as the other language queues: the first debug in a fresh profile can be slow (M5-A finding 2).
    const rustDebug = raw('queue-rust.json').find((s) => s.step === 'debugRun');
    expect((debug as { timeoutMs?: number }).timeoutMs).toBe(rustDebug?.timeoutMs);
    expect(inputs).toMatchObject({ config: 'm3b-node', file: 'src/main.ts', line: (debug as { line: number }).line });
    const lines = readFileSync(join(fixture, 'src', 'main.ts'), 'utf8').split(/\r?\n/);
    const line = (debug as { line: number }).line;
    expect(lines[line - 1]).toMatch(/^\s*const answer = compute\(\);/);
    expect(lines[line]).toContain('answer');
  });

  it('the fixture launches main.ts with the built-in Node.js debugger', () => {
    const launch = JSON.parse(readFileSync(join(fixture, '.vscode', 'launch.json'), 'utf8')) as { version: string; configurations: Record<string, unknown>[] };
    expect(launch.version).toBe('0.2.0');
    expect(launch.configurations).toContainEqual(
      expect.objectContaining({ name: 'm3b-node', type: 'node', request: 'launch', program: '${workspaceFolder}/src/main.ts' }),
    );
  });

  it('the bundle check waits for vitest.explorer', () => {
    expect(steps.find((s) => s.label === 'b9-bundle-installed')?.argv).toEqual(['sh', '-c', '{{file:wait-extensions.sh}}', 'sh', 'vitest.explorer']);
  });

  it('the B5 queue starts editing, runs the watch server, stops in the debugger and waits', () => {
    const b5 = raw('queue-b5-node.json');
    const q = parseQueue(JSON.parse(fill(readFileSync(join(e2e, 'm3b', 'queue-b5-node.json'), 'utf8'))));
    expect(q.steps.length).toBe(b5.length);
    const debugLine = (parsed().find((s) => s.step === 'debugRun') as { line: number }).line;
    expect(b5).toEqual([
      { step: 'startEditing', window: 'local', account: 'dev1', switchTimeoutMs: 1800000 },
      { step: 'waitFor', window: 'container', condition: { kind: 'wsEngineRunning' }, timeoutMs: 900000 },
      { step: 'runTask', window: 'container', label: 'm3b-watch', timeoutMs: 180000, detach: true },
      { step: 'debugRun', window: 'container', config: 'm3b-node', file: 'src/main.ts', line: debugLine, variable: 'answer', expect: '42', timeoutMs: 600000, keepStopped: true },
      { step: 'mark', window: 'container', label: 'b5-ready' },
      { step: 'wait', window: 'container', ms: 1500000 },
    ]);
  });

  it('the fixture ignores node_modules', () => {
    expect(readFileSync(join(fixture, '.gitignore'), 'utf8').split(/\r?\n/)).toContain('node_modules/');
  });
});

// M5-B2 plan Task 3: the C/C++ measurement queue and fixture ("계획에서 정한 값", Review Focus 2, 3 and 5).
describe('M5-B2 cpp queue', () => {
  const e2e = join(__dirname, '..', '..', '..', 'scripts', 'e2e');
  const fixture = join(e2e, 'fixtures', 'm3b', 'cpp');
  const fill = (text: string) =>
    text
      .replace(/"\{\{file:[a-z0-9.-]+\}\}"/g, JSON.stringify('true'))
      .replace(/"\{\{num:[A-Za-z]+\}\}"/g, '0')
      .replace(/\{\{projectId\}\}/g, '00000000-0000-4000-8000-000000000000')
      .replace(/\{\{(clone|repo|work|appData|localAppData|temp|fixture:[a-z0-9-]+)\}\}/g, '/m3b/stand-in')
      .replace(/\{\{[A-Za-z]+(:[a-z]+)?\}\}/g, 'x');
  // The raw template: `{{file:…}}` arguments stay as written.
  type RawStep = { step: string; window?: string; label?: string; path?: string; file?: string; line?: number; argv?: string[]; [key: string]: unknown };
  const raw = (name: string) => (JSON.parse(readFileSync(join(e2e, 'm3b', name), 'utf8')) as { steps: RawStep[] }).steps;
  const steps = raw('queue-cpp.json');
  const firstStop = steps.findIndex((s) => s.step === 'stopEditing');
  const after = (i: number, test: (s: RawStep) => boolean) => steps.findIndex((s, j) => j > i && test(s));
  const LANG_CHECK = '#include "answer.h"\nint broken = not_declared;\nint used(void) { return compute(); }\n';
  // The plan's "검사 명령", verbatim.
  const INDEX_CHECK = ['sh', '-c', String.raw`for i in $(seq 60); do find /workspace/.cache/clangd/index -name '*.idx' 2>/dev/null | grep -q . && exit 0; sleep 1; done; exit 1`];
  const NO_DOWNLOAD = [
    'sh',
    '-c',
    String.raw`for d in /root/.cursor-server /root/.vscode-server; do [ -d "$d" ] || continue; find "$d" -path '*llvm-vs-code-extensions*' -type f -perm -u+x \( -name 'clangd*' -o -name 'lldb*' \) | grep -q . && exit 1; done; exit 0`,
  ];
  const secondDebugs = () => steps.filter((s, i) => i > firstStop && s.step === 'debugRun');

  it('parses, imports with the cpp image and writes a .cpp canary', () => {
    const parsed = parseQueue(JSON.parse(fill(readFileSync(join(e2e, 'm3b', 'queue-cpp.json'), 'utf8')))).steps;
    expect(parsed.length).toBe(steps.length);
    expect(steps.find((s) => s.step === 'command' && s.id === 'sbuild.importCode')?.answers).toEqual({ devImage: 'cpp' });
    expect(steps.find((s) => s.step === 'canaryWrite')).toEqual({ step: 'canaryWrite', window: 'container', dir: 'canary', suffix: '.cpp' });
    expect(steps.find((s) => s.step === 'canaryFixture')).toEqual({ step: 'canaryFixture', window: 'container', lang: 'cpp', dir: 'tests' });
  });

  it('the first session waits for lldb-dap, builds and debugs main.cpp right after the B6 checks', () => {
    const b6 = steps.findIndex((s) => s.label === 'b6-no-host-forwarding-first');
    expect(b6).toBeGreaterThan(0);
    expect(firstStop).toBe(b6 + 4);
    const mainLine = secondDebugs()[0]?.line;
    expect(steps.slice(b6 + 1, b6 + 4)).toEqual([
      { step: 'containerCheck', window: 'container', label: 'b9-first-session-lldb-dap', argv: ['sh', '-c', '{{file:wait-extensions.sh}}', 'sh', 'llvm-vs-code-extensions.lldb-dap'], expectExit: 0, timeoutMs: 1000000 },
      { step: 'runTask', window: 'container', label: 'm3b-build', timeoutMs: 600000 },
      { step: 'debugRun', window: 'container', config: 'm3b-cpp', file: 'src/main.cpp', line: mainLine, variable: 'answer', expect: '42', timeoutMs: 1800000, continueOnFail: true },
    ]);
  });

  it('after the first stop, one build runs after canaryFixture and before the first languageCheck and runTests', () => {
    const build = after(firstStop, (s) => s.step === 'runTask' && s.label === 'm3b-build');
    expect(steps[build]).toEqual({ step: 'runTask', window: 'container', label: 'm3b-build', timeoutMs: 600000 });
    expect(build).toBeGreaterThan(steps.findIndex((s) => s.step === 'canaryFixture'));
    expect(build).toBeLessThan(steps.findIndex((s) => s.step === 'languageCheck'));
    const tests = steps.findIndex((s) => s.step === 'runTests');
    expect(build).toBeLessThan(tests);
    expect(steps[tests]).toEqual({ step: 'runTests', window: 'container', discoverMs: 120000, timeoutMs: 1800000, continueOnFail: true });
  });

  it('after the second build, waits out clangd 19 keeping "no compilation database" for 30 s before the first languageCheck', () => {
    // clangd caches a missing compile_commands.json for 30 s (RevalidateMissingAfter). A lookup from the session start
    // that fell before the build kept the next file's lookup from finding it, and with no later lookup inside the
    // 60 s of a-clangd-index the background index never started (M5-B2 c-cpp5, c-cpp6; measured with clangd alone).
    const build = after(firstStop, (s) => s.step === 'runTask' && s.label === 'm3b-build');
    expect(steps[build + 1]).toEqual({
      step: 'containerCheck',
      window: 'container',
      label: 'clangd-cdb-wait',
      argv: ['sh', '-c', 'test -f /workspace/build/compile_commands.json && sleep 31'],
      expectExit: 0,
      timeoutMs: 60000,
    });
    expect(steps[build + 2]).toMatchObject({ step: 'writeFile', path: 'src/lang_check.c' });
  });

  it('(a) checks a .c and a .cpp file after the bundle, the .cpp one also with clangd and its index', () => {
    const write = steps.findIndex((s) => s.step === 'writeFile' && s.path === 'src/lang_check.c');
    expect(write).toBeGreaterThan(steps.findIndex((s) => s.label === 'b9-bundle-installed'));
    const definition = { line: 2, character: 24 };
    expect(steps.slice(write, write + 8)).toEqual([
      { step: 'writeFile', window: 'container', path: 'src/lang_check.c', content: LANG_CHECK },
      { step: 'languageCheck', window: 'container', path: 'src/lang_check.c', definition, diagnostics: true },
      { step: 'deleteFile', window: 'container', path: 'src/lang_check.c' },
      { step: 'writeFile', window: 'container', path: 'src/lang_check.cpp', content: LANG_CHECK },
      { step: 'languageCheck', window: 'container', path: 'src/lang_check.cpp', definition, diagnostics: true },
      // clangd renames its main thread to clangd.main, which is the process name pgrep -x sees (M5-B2 measurement).
      // Matching the command line also shows the clangd.path setting was used.
      { step: 'containerCheck', window: 'container', label: 'a-clangd', argv: ['pgrep', '-f', '^/usr/bin/clangd( |$)'], expectExit: 0 },
      { step: 'containerCheck', window: 'container', label: 'a-clangd-index', argv: INDEX_CHECK, expectExit: 0, timeoutMs: 90000 },
      { step: 'deleteFile', window: 'container', path: 'src/lang_check.cpp' },
    ]);
    // definition.character points at the first letter of `compute` on line 2 (0-based).
    expect(LANG_CHECK.split('\n')[2].indexOf('compute')).toBe(24);
    // The test file opens after (a) and before the tests run.
    const open = steps.findIndex((s) => s.step === 'openFile');
    expect(steps[open]).toEqual({ step: 'openFile', window: 'container', path: 'tests/canary_test.cpp' });
    expect(open).toBeGreaterThan(write + 7);
    expect(open).toBeLessThan(steps.findIndex((s) => s.step === 'runTests'));
  });

  it('the second session debugs main.cpp, then answer.c, on the lines that set answer', () => {
    const debugs = secondDebugs();
    expect(debugs.map((d) => d.file)).toEqual(['src/main.cpp', 'src/answer.c']);
    // The same ceiling as the other language queues: the first debug in a fresh profile can be slow (M5-A finding 2).
    const rustDebug = raw('queue-rust.json').find((s) => s.step === 'debugRun');
    const setsAnswer: Record<string, RegExp> = { 'src/main.cpp': /^\s*int answer = compute\(\);/, 'src/answer.c': /^\s*int answer = 6 \* 7;/ };
    for (const d of debugs) {
      expect(d).toMatchObject({ window: 'container', config: 'm3b-cpp', variable: 'answer', expect: '42', timeoutMs: rustDebug?.timeoutMs });
      const lines = readFileSync(join(fixture, ...String(d.file).split('/')), 'utf8').split(/\r?\n/);
      const line = d.line as number;
      expect(lines[line - 1]).toMatch(setsAnswer[String(d.file)]);
      expect(lines[line]).toContain('answer');
    }
    const inputs = steps.find((s) => s.step === 'debugInputs');
    expect(inputs).toMatchObject({ window: 'container', config: 'm3b-cpp', file: 'src/main.cpp', line: debugs[0].line });
  });

  it('the fixture launches build/m3b-main with lldb-dap after m3b-build, and leaves ASLR to the Machine setting', () => {
    const launch = JSON.parse(readFileSync(join(fixture, '.vscode', 'launch.json'), 'utf8')) as { version: string; configurations: Record<string, unknown>[] };
    expect(launch.version).toBe('0.2.0');
    const config = launch.configurations.find((c) => c.name === 'm3b-cpp');
    expect(config).toMatchObject({ type: 'lldb-dap', request: 'launch', program: '${workspaceFolder}/build/m3b-main', preLaunchTask: 'm3b-build' });
    // A value here would override the Machine settings: initCommands (even an empty list) or disableASLR.
    expect(config).not.toHaveProperty('initCommands');
    expect(config).not.toHaveProperty('disableASLR');
  });

  it('the fixture builds with Debug and watches the marker header', () => {
    const { tasks } = JSON.parse(readFileSync(join(fixture, '.vscode', 'tasks.json'), 'utf8')) as { tasks: { label: string; command: string }[] };
    expect(tasks.find((t) => t.label === 'm3b-build')?.command).toBe('cmake -S . -B build -G Ninja -DCMAKE_BUILD_TYPE=Debug && cmake --build build');
    expect(tasks.find((t) => t.label === 'm3b-watch')?.command).toBe("sh .vscode/m3b-watch.sh h sh -c 'cmake --build build --target m3b-serve && exec build/m3b-serve'");
  });

  it('the bundle check waits for the three extensions', () => {
    expect(steps.find((s) => s.label === 'b9-bundle-installed')?.argv).toEqual([
      'sh',
      '-c',
      '{{file:wait-extensions.sh}}',
      'sh',
      'llvm-vs-code-extensions.vscode-clangd',
      'llvm-vs-code-extensions.lldb-dap',
      'matepek.vscode-catch2-test-adapter',
    ]);
  });

  it('checks that no clangd or lldb was downloaded, after the last debugRun and before secretScan', () => {
    const at = steps.findIndex((s) => s.label === 'c-no-download');
    expect(steps[at]).toEqual({ step: 'containerCheck', window: 'container', label: 'c-no-download', argv: NO_DOWNLOAD, expectExit: 0 });
    expect(at).toBeGreaterThan(steps.map((s) => s.step).lastIndexOf('debugRun'));
    expect(at).toBeLessThan(steps.findIndex((s) => s.step === 'secretScan'));
  });

  it('has no B8, B4 or B10 steps', () => {
    expect(steps.filter((s) => /^b(8|4|10)-/.test(s.label ?? '')).map((s) => s.label)).toEqual([]);
  });

  it('keeps the Node.js queue frame: sessions, tree digest, workspace size, B6, B11, terminal, m3b-print and secretScan', () => {
    const FRAME = ['connect', 'waitFor', 'startEditing', 'stopEditing', 'treeDigest', 'workspaceBytes', 'terminalCanary', 'secretScan'];
    const frame = (s: RawStep) => FRAME.includes(s.step) || /^b(6|11)-/.test(s.label ?? '') || s.label === 'm3b-print';
    // Only the secretScan target's label names the language.
    const asCpp = (s: RawStep) =>
      s.step === 'secretScan' ? { ...s, targets: (s.targets as { label: string }[]).map((t) => ({ ...t, label: 'cpp-inspect' })) } : s;
    expect(steps.filter(frame)).toEqual(raw('queue-node.json').filter(frame).map(asCpp));
  });

  // The full queue leaves the clone at m3b-v2 (it saves v2 for the watch check), so B5 puts the fixture's v1 back
  // before it builds rather than depend on how far that run got (M5-B2 measurement).
  it('the B5 queue puts the v1 marker back, builds, runs the watch server and sees it before it stops in the debugger', () => {
    const b5 = raw('queue-b5-cpp.json');
    const q = parseQueue(JSON.parse(fill(readFileSync(join(e2e, 'm3b', 'queue-b5-cpp.json'), 'utf8'))));
    expect(q.steps.length).toBe(b5.length);
    const v1 = readFileSync(join(fixture, 'src', 'm3b_marker.h'), 'utf8');
    expect(v1).toContain('m3b-v1');
    expect(b5).toEqual([
      { step: 'startEditing', window: 'local', account: 'dev1', switchTimeoutMs: 1800000 },
      { step: 'waitFor', window: 'container', condition: { kind: 'wsEngineRunning' }, timeoutMs: 900000 },
      { step: 'writeFile', window: 'container', path: 'src/m3b_marker.h', content: v1 },
      { step: 'runTask', window: 'container', label: 'm3b-build', timeoutMs: 600000 },
      { step: 'runTask', window: 'container', label: 'm3b-watch', timeoutMs: 180000, detach: true },
      { step: 'portCheck', window: 'container', port: 8770, timeoutMs: 180000, expectBody: 'm3b-v1' },
      { step: 'debugRun', window: 'container', config: 'm3b-cpp', file: 'src/main.cpp', line: secondDebugs()[0]?.line, variable: 'answer', expect: '42', timeoutMs: 600000, keepStopped: true },
      { step: 'mark', window: 'container', label: 'b5-ready' },
      { step: 'wait', window: 'container', ms: 1500000 },
    ]);
  });

  it('the fixture ignores its build folder and the clangd index', () => {
    const lines = readFileSync(join(fixture, '.gitignore'), 'utf8').split(/\r?\n/);
    expect(lines).toContain('build/');
    expect(lines).toContain('.cache/');
  });
});

// M5-B3 plan Task 5: the Java measurement queue and fixture ("계획에서 정한 값", Review Focus 2 and 3).
describe('M5-B3 java queue', () => {
  const e2e = join(__dirname, '..', '..', '..', 'scripts', 'e2e');
  const fixture = join(e2e, 'fixtures', 'm3b', 'java');
  const fill = (text: string) =>
    text
      .replace(/"\{\{file:[a-z0-9.-]+\}\}"/g, JSON.stringify('true'))
      .replace(/"\{\{num:[A-Za-z]+\}\}"/g, '0')
      .replace(/\{\{projectId\}\}/g, '00000000-0000-4000-8000-000000000000')
      .replace(/\{\{(clone|repo|work|appData|localAppData|temp|fixture:[a-z0-9-]+)\}\}/g, '/m3b/stand-in')
      .replace(/\{\{[A-Za-z]+(:[a-z]+)?\}\}/g, 'x');
  // The raw template: `{{file:…}}` arguments stay as written.
  type RawStep = { step: string; window?: string; label?: string; path?: string; file?: string; line?: number; argv?: string[]; [key: string]: unknown };
  const raw = (name: string) => (JSON.parse(readFileSync(join(e2e, 'm3b', name), 'utf8')) as { steps: RawStep[] }).steps;
  const steps = raw('queue-java.json');
  const firstStop = steps.findIndex((s) => s.step === 'stopEditing');
  const secondDebugs = () => steps.filter((s, i) => i > firstStop && s.step === 'debugRun');
  const APP = 'src/main/java/m3b/App.java';
  const LANG_FILE = 'src/main/java/m3b/LangCheck.java';
  const LANG_CHECK = 'package m3b;\n\nclass LangCheck {\n  int broken = "not a number";\n  int used() { return App.compute(); }\n}\n';
  const MARKER = 'src/main/java/m3b/serve/Marker.java';
  const MARKER_V1 = 'package m3b.serve;\n\nfinal class Marker {\n  static final String MARKER = "m3b-v1";\n\n  private Marker() {}\n}\n';
  const BUNDLE = ['sh', '-c', '{{file:wait-extensions.sh}}', 'sh', 'redhat.java', 'vscjava.vscode-java-debug', 'vscjava.vscode-java-test'];
  // The general debugRun of the second session: the one after the tests.
  const debugLine = () => secondDebugs()[1]?.line;

  it('parses, imports with the java image, writes a .txt canary into the resources and the canary test into the test sources', () => {
    const parsed = parseQueue(JSON.parse(fill(readFileSync(join(e2e, 'm3b', 'queue-java.json'), 'utf8')))).steps;
    expect(parsed.length).toBe(steps.length);
    expect(steps.find((s) => s.step === 'command' && s.id === 'sbuild.importCode')?.answers).toEqual({ devImage: 'java' });
    expect(steps.find((s) => s.step === 'canaryWrite')).toEqual({ step: 'canaryWrite', window: 'container', dir: 'src/main/resources/m3b', suffix: '.txt' });
    expect(steps.find((s) => s.step === 'canaryFixture')).toEqual({ step: 'canaryFixture', window: 'container', lang: 'java', dir: 'src/test/java/m3b' });
  });

  it('keeps the Node.js queue frame: sessions, tree digest, workspace size, B6, B11, terminal, m3b-print and secretScan', () => {
    const FRAME = ['connect', 'waitFor', 'startEditing', 'stopEditing', 'treeDigest', 'workspaceBytes', 'terminalCanary', 'secretScan'];
    const frame = (s: RawStep) => FRAME.includes(s.step) || /^b(6|11)-/.test(s.label ?? '') || s.label === 'm3b-print';
    // Only the secretScan target's label names the language.
    const asJava = (s: RawStep) =>
      s.step === 'secretScan' ? { ...s, targets: (s.targets as { label: string }[]).map((t) => ({ ...t, label: 'java-inspect' })) } : s;
    expect(steps.filter(frame)).toEqual(raw('queue-node.json').filter(frame).map(asJava));
  });

  it('the first session waits for the three extensions and debugs App.java right after the B6 checks', () => {
    const b6 = steps.findIndex((s) => s.label === 'b6-no-host-forwarding-first');
    expect(b6).toBeGreaterThan(0);
    expect(firstStop).toBe(b6 + 3);
    expect(debugLine()).toBeGreaterThan(0);
    expect(steps.slice(b6 + 1, b6 + 3)).toEqual([
      { step: 'containerCheck', window: 'container', label: 'b9-first-session-java', argv: BUNDLE, expectExit: 0, timeoutMs: 1000000 },
      { step: 'debugRun', window: 'container', config: 'm3b-java', file: APP, line: debugLine(), variable: 'answer', expect: '42', timeoutMs: 1800000, continueOnFail: true },
    ]);
  });

  it('test-compile runs after m3b-print and before the bundle check and the tests', () => {
    const b8 = steps.findIndex((s) => s.label === 'b8-mvn-test-compile');
    expect(steps[b8]).toEqual({
      step: 'containerCheck',
      window: 'container',
      label: 'b8-mvn-test-compile',
      argv: ['bash', '-lc', 'cd /workspace && mvn -B -q test-compile'],
      expectExit: 0,
      timeoutMs: 1800000,
    });
    expect(b8).toBeGreaterThan(steps.findIndex((s) => s.label === 'm3b-print'));
    expect(b8).toBeLessThan(steps.findIndex((s) => s.label === 'b9-bundle-installed'));
    expect(b8).toBeLessThan(steps.findIndex((s) => s.step === 'runTests'));
  });

  it('the bundle check waits for the three extensions', () => {
    expect(steps.find((s) => s.label === 'b9-bundle-installed')?.argv).toEqual(BUNDLE);
  });

  it('(a) checks LangCheck.java and jdt.ls, and debugs while its build error is still there, after the bundle', () => {
    const write = steps.findIndex((s) => s.step === 'writeFile' && s.path === LANG_FILE);
    expect(write).toBeGreaterThan(steps.findIndex((s) => s.label === 'b9-bundle-installed'));
    expect(steps.slice(write, write + 5)).toEqual([
      { step: 'writeFile', window: 'container', path: LANG_FILE, content: LANG_CHECK },
      { step: 'languageCheck', window: 'container', path: LANG_FILE, definition: { line: 4, character: 26 }, diagnostics: true },
      { step: 'containerCheck', window: 'container', label: 'a-jdtls', argv: ['pgrep', '-f', '[o]rg.eclipse.equinox.launcher'], expectExit: 0 },
      // Review Focus 2: with no build error the modal never shows whatever the setting, so this debug runs while
      // LangCheck.java still fails to compile.
      { step: 'debugRun', window: 'container', config: 'm3b-java', file: APP, line: debugLine(), variable: 'answer', expect: '42', timeoutMs: 1800000, continueOnFail: true },
      { step: 'deleteFile', window: 'container', path: LANG_FILE },
    ]);
    // definition.character points at the first letter of `compute` on line 4 (0-based).
    expect(LANG_CHECK.split('\n')[4].indexOf('compute')).toBe(26);
    // The canary test opens after (a) and before the tests run.
    const open = steps.findIndex((s) => s.step === 'openFile');
    expect(steps[open]).toEqual({ step: 'openFile', window: 'container', path: 'src/test/java/m3b/CanaryTest.java' });
    expect(open).toBeGreaterThan(write + 4);
    const tests = steps.findIndex((s) => s.step === 'runTests');
    expect(open).toBeLessThan(tests);
    expect(steps[tests]).toEqual({ step: 'runTests', window: 'container', discoverMs: 120000, timeoutMs: 1800000, continueOnFail: true });
  });

  it('the second session debugs App.java twice, on the line that sets answer, the second time after the tests', () => {
    const debugs = secondDebugs();
    expect(debugs.length).toBe(2);
    // The same ceiling as the other language queues: the first debug in a fresh profile can be slow (M5-A finding 2).
    const rustDebug = raw('queue-rust.json').find((s) => s.step === 'debugRun');
    for (const d of debugs) {
      expect(d).toMatchObject({ window: 'container', config: 'm3b-java', file: APP, variable: 'answer', expect: '42', timeoutMs: rustDebug?.timeoutMs });
    }
    expect(debugs[0].line).toBe(debugs[1].line);
    expect(debugs[1]).not.toHaveProperty('continueOnFail');
    // Stopped at the breakpoint through B4, the debuggee would hold the session while mvn install runs (Grok review).
    expect(debugs[1]).not.toHaveProperty('keepStopped');
    expect(steps.indexOf(debugs[1])).toBeGreaterThan(steps.findIndex((s) => s.step === 'runTests'));
    const lines = readFileSync(join(fixture, ...APP.split('/')), 'utf8').split(/\r?\n/);
    const line = debugs[1].line as number;
    expect(lines[line - 1]).toMatch(/^\s*int answer = compute\(\);/);
    expect(lines[line]).toContain('answer');
    const inputs = steps.find((s) => s.step === 'debugInputs');
    expect(inputs).toMatchObject({ window: 'container', config: 'm3b-java', file: APP, line });
  });

  it('the fixture launches m3b.App with the Java debugger and no projectName', () => {
    const launch = JSON.parse(readFileSync(join(fixture, '.vscode', 'launch.json'), 'utf8')) as { version: string; configurations: Record<string, unknown>[] };
    expect(launch.version).toBe('0.2.0');
    const config = launch.configurations.find((c) => c.name === 'm3b-java');
    expect(config).toMatchObject({ type: 'java', request: 'launch', mainClass: 'm3b.App' });
    // A name other than the one jdt.ls gives the project held the debug start on a notification (spike).
    expect(config).not.toHaveProperty('projectName');
  });

  it('the fixture watches the serve package with javac into /tmp', () => {
    const { tasks } = JSON.parse(readFileSync(join(fixture, '.vscode', 'tasks.json'), 'utf8')) as { tasks: { label: string; command: string }[] };
    expect(tasks.find((t) => t.label === 'm3b-watch')?.command).toBe(
      "sh .vscode/m3b-watch.sh java sh -c 'javac -d /tmp/m3b-serve src/main/java/m3b/serve/*.java && exec java -cp /tmp/m3b-serve m3b.serve.Serve'",
    );
    expect(readFileSync(join(fixture, ...MARKER.split('/')), 'utf8')).toBe(MARKER_V1);
  });

  it('B4 installs, sees its own jar only under installed/, and scans the cache volume from a container of its own', () => {
    const lastInputs = steps.map((s) => s.step).lastIndexOf('debugInputs');
    const scan = steps.findIndex((s) => s.step === 'secretScan');
    // AGENTS.md: every container runs with --ulimit core=1, so a crash leaves no dump with the canaries on the host.
    const hostArgv = [
      'docker', 'run', '--rm', '-i', '--label', 'project=SchrodingerBuild', '--ulimit', 'core=1', '--network', 'none',
      '-v', '{{devCacheVolume:maven}}:/v:ro', '{{scanImage}}', 'python3', '-c', '{{file:cache-scan.py}}', '/v',
    ];
    expect(steps.slice(lastInputs + 1, scan)).toEqual([
      { step: 'containerCheck', window: 'container', label: 'b4-mvn-install', argv: ['bash', '-lc', 'cd /workspace && mvn -B -q install -DskipTests'], expectExit: 0, timeoutMs: 1800000, continueOnFail: true },
      {
        step: 'containerCheck',
        window: 'container',
        label: 'b4-installed-on-tmpfs',
        argv: ['sh', '-c', "find /root/.m2/repository/installed -name 'm3b-java-fixture-0.1.0.jar' | grep -q . && ! find /root/.m2/repository/cached -path '*/m3b/m3b-java-fixture/*' | grep -q ."],
        expectExit: 0,
        continueOnFail: true,
      },
      { step: 'hostCheck', window: 'container', label: 'b4-cache-scan', argv: hostArgv, stdin: 'canary', expectExit: 0, timeoutMs: 1800000, continueOnFail: true },
      { step: 'hostCheck', window: 'container', label: 'b4-cache-scan-test', argv: hostArgv, stdin: 'canaryTest', expectExit: 0, timeoutMs: 1800000, continueOnFail: true },
    ]);
  });

  it('the fixture coordinates are the ones B4 looks for', () => {
    const pom = readFileSync(join(fixture, 'pom.xml'), 'utf8');
    expect(pom).toMatch(/<groupId>m3b<\/groupId>\s*<artifactId>m3b-java-fixture<\/artifactId>\s*<version>0\.1\.0<\/version>\s*<packaging>jar<\/packaging>/);
  });

  it('has no B10 steps', () => {
    expect(steps.filter((s) => /^b10-/.test(s.label ?? '')).map((s) => s.label)).toEqual([]);
  });

  // The full queue leaves the clone at m3b-v2 (it saves v2 for the watch check), so B5 puts the fixture's v1 back first
  // (M5-B2 measurement). A full queue that stopped inside (a) also left LangCheck.java with its build error, which would
  // put the debug start behind the build failure modal if the Machine setting did not hold (Grok review). rm -f exits 0
  // whether or not the file is there; deleteFile fails on a missing file. The watch compiles on its own, so there is
  // no build step.
  it('the B5 queue puts the v1 marker back, drops a leftover LangCheck.java, runs the watch server and sees it before it stops in the debugger', () => {
    const b5 = raw('queue-b5-java.json');
    const q = parseQueue(JSON.parse(fill(readFileSync(join(e2e, 'm3b', 'queue-b5-java.json'), 'utf8'))));
    expect(q.steps.length).toBe(b5.length);
    expect(b5).toEqual([
      { step: 'startEditing', window: 'local', account: 'dev1', switchTimeoutMs: 1800000 },
      { step: 'waitFor', window: 'container', condition: { kind: 'wsEngineRunning' }, timeoutMs: 900000 },
      { step: 'writeFile', window: 'container', path: MARKER, content: readFileSync(join(fixture, ...MARKER.split('/')), 'utf8') },
      { step: 'containerCheck', window: 'container', label: 'b5-no-lang-check', argv: ['rm', '-f', `/workspace/${LANG_FILE}`], expectExit: 0 },
      { step: 'runTask', window: 'container', label: 'm3b-watch', timeoutMs: 180000, detach: true },
      { step: 'portCheck', window: 'container', port: 8771, timeoutMs: 180000, expectBody: 'm3b-v1' },
      { step: 'debugRun', window: 'container', config: 'm3b-java', file: APP, line: debugLine(), variable: 'answer', expect: '42', timeoutMs: 600000, keepStopped: true },
      { step: 'mark', window: 'container', label: 'b5-ready' },
      { step: 'wait', window: 'container', ms: 1500000 },
    ]);
  });

  it('the fixture uses the java image with the maven cache and ignores target/', () => {
    const yml = readFileSync(join(fixture, 'schrodinger.yml'), 'utf8').split(/\r?\n/);
    expect(yml).toContain('devImage: java');
    expect(yml).toContain('  caches: [maven]');
    expect(readFileSync(join(fixture, '.gitignore'), 'utf8').split(/\r?\n/)).toContain('target/');
  });

  // Design 8: languages share the extension volume, so a Go run after the Java one checks that jdt.ls stayed out.
  // M5-B4 put a-no-roslyn between it and the last secretScan.
  it('the Go queue checks no jdt.ls runs, right before a-no-roslyn and its last secretScan', () => {
    const go = raw('queue-go.json');
    const scan = go.map((s) => s.step).lastIndexOf('secretScan');
    expect(scan).toBeGreaterThan(go.findIndex((s) => s.step === 'stopEditing'));
    expect(go[scan - 2]).toEqual({
      step: 'containerCheck',
      window: 'container',
      label: 'a-no-jdtls',
      argv: ['sh', '-c', "! pgrep -f '[o]rg.eclipse.equinox.launcher'"],
      expectExit: 0,
      continueOnFail: true,
    });
  });
});

// M5-B4 plan Task 4: the C# measurement queue and fixture ("계획에서 정한 값").
describe('M5-B4 csharp queue', () => {
  const e2e = join(__dirname, '..', '..', '..', 'scripts', 'e2e');
  const fixture = join(e2e, 'fixtures', 'm3b', 'csharp');
  const fill = (text: string) =>
    text
      .replace(/"\{\{file:[a-z0-9.-]+\}\}"/g, JSON.stringify('true'))
      .replace(/"\{\{num:[A-Za-z]+\}\}"/g, '0')
      .replace(/\{\{projectId\}\}/g, '00000000-0000-4000-8000-000000000000')
      .replace(/\{\{(clone|repo|work|appData|localAppData|temp|fixture:[a-z0-9-]+)\}\}/g, '/m3b/stand-in')
      .replace(/\{\{[A-Za-z]+(:[a-z]+)?\}\}/g, 'x');
  type RawStep = { step: string; window?: string; label?: string; path?: string; argv?: string[]; [key: string]: unknown };
  const raw = (name: string) => (JSON.parse(readFileSync(join(e2e, 'm3b', name), 'utf8')) as { steps: RawStep[] }).steps;
  const read = (rel: string) => readFileSync(join(fixture, ...rel.split('/')), 'utf8');
  const steps = raw('queue-csharp.json');
  const firstStop = steps.findIndex((s) => s.step === 'stopEditing');
  const lastScan = steps.map((s) => s.step).lastIndexOf('secretScan');
  const APP = 'app/Program.cs';
  const LANG_FILE = 'app/LangCheck.cs';
  const LANG_CHECK = 'namespace M3b;\n\nclass LangCheck\n{\n    int broken = "not a number";\n    int Used() => App.Compute();\n}\n';
  const MARKER = 'serve/Marker.cs';
  const MARKER_V1 = 'namespace M3b.Serve;\n\nstatic class Marker\n{\n    public static string Value() => "m3b-v1";\n}\n';
  const BUNDLE = ['sh', '-c', '{{file:wait-extensions.sh}}', 'sh', 'muhammad-sammy.csharp', 'nifty.nifty-dotnet', 'ms-dotnettools.vscode-dotnet-runtime'];
  const DEBUG = { step: 'debugRun', window: 'container', config: 'm3b-csharp', file: APP, line: 9, variable: 'answer', expect: '42', timeoutMs: 1800000 };
  // Design 8 "받지 않음": no OmniSharp under a live C# extension folder and no .NET the runtime extension fetched.
  const NO_OMNISHARP: RawStep = {
    step: 'containerCheck',
    window: 'container',
    label: 'c-no-omnisharp',
    argv: [
      'sh',
      '-c',
      'for d in /root/.cursor-server/extensions/muhammad-sammy.csharp-* /root/.vscode-server/extensions/muhammad-sammy.csharp-*; do [ -d "$d" ] || continue; grep -qsF "\\"${d##*/}\\"" "${d%/*}/.obsolete" && continue; [ -e "$d/.omnisharp" ] && exit 1; done; for g in /root/.cursor-server/data/User/globalStorage/ms-dotnettools.vscode-dotnet-runtime /root/.vscode-server/data/User/globalStorage/ms-dotnettools.vscode-dotnet-runtime; do find "$g" -type f 2>/dev/null | grep -q . && exit 2; done; exit 0',
    ],
    expectExit: 0,
    continueOnFail: true,
  };

  it('parses, imports with the csharp image, writes a .txt canary into the library and the canary test into the test project', () => {
    const parsed = parseQueue(JSON.parse(fill(readFileSync(join(e2e, 'm3b', 'queue-csharp.json'), 'utf8')))).steps;
    expect(parsed.length).toBe(steps.length);
    expect(steps.find((s) => s.step === 'command' && s.id === 'sbuild.importCode')?.answers).toEqual({ devImage: 'csharp' });
    expect(steps.find((s) => s.step === 'canaryWrite')).toEqual({ step: 'canaryWrite', window: 'container', dir: 'lib/m3b', suffix: '.txt' });
    expect(steps.find((s) => s.step === 'canaryFixture')).toEqual({ step: 'canaryFixture', window: 'container', lang: 'csharp', dir: 'test' });
  });

  it('keeps the Node.js queue frame: sessions, tree digest, workspace size, B6, B11, terminal, m3b-print and secretScan', () => {
    const FRAME = ['connect', 'waitFor', 'startEditing', 'stopEditing', 'treeDigest', 'workspaceBytes', 'terminalCanary', 'secretScan'];
    const frame = (s: RawStep) => FRAME.includes(s.step) || /^b(6|11)-/.test(s.label ?? '') || s.label === 'm3b-print';
    const asCsharp = (s: RawStep) =>
      s.step === 'secretScan' ? { ...s, targets: (s.targets as { label: string }[]).map((t) => ({ ...t, label: 'csharp-inspect' })) } : s;
    expect(steps.filter(frame)).toEqual(raw('queue-node.json').filter(frame).map(asCsharp));
  });

  it('the csharp queue checks the language server, the first session and no download', () => {
    // First session: the bundle, a debug of Program.cs, then no download (OmniSharp would come with the first C# file).
    const b6 = steps.findIndex((s) => s.label === 'b6-no-host-forwarding-first');
    expect(b6).toBeGreaterThan(0);
    expect(firstStop).toBe(b6 + 4);
    expect(steps.slice(b6 + 1, b6 + 4)).toEqual([
      { step: 'containerCheck', window: 'container', label: 'b9-first-session-csharp', argv: BUNDLE, expectExit: 0, timeoutMs: 1000000 },
      { ...DEBUG, continueOnFail: true },
      NO_OMNISHARP,
    ]);
    // Second session: B8 restores the tests (and app) after m3b-print, before the bundle check and the tests.
    const print = steps.findIndex((s) => s.label === 'm3b-print');
    const b8 = steps.findIndex((s) => s.label === 'b8-dotnet-restore');
    const b9 = steps.findIndex((s) => s.label === 'b9-bundle-installed');
    expect(steps[b8]).toEqual({
      step: 'containerCheck',
      window: 'container',
      label: 'b8-dotnet-restore',
      argv: ['bash', '-lc', 'cd /workspace && dotnet restore test'],
      expectExit: 0,
      timeoutMs: 1800000,
    });
    expect(print).toBeLessThan(b8);
    expect(b8 + 1).toBe(b9);
    expect(steps[b9]).toEqual({ step: 'containerCheck', window: 'container', label: 'b9-bundle-installed', argv: BUNDLE, expectExit: 0, timeoutMs: 1000000 });
    // (a) right after the bundle check; the file goes before the debug, which a build error would stop.
    expect(steps.slice(b9 + 1, b9 + 5)).toEqual([
      { step: 'writeFile', window: 'container', path: LANG_FILE, content: LANG_CHECK },
      { step: 'languageCheck', window: 'container', path: LANG_FILE, definition: { line: 5, character: 22 }, diagnostics: true },
      { step: 'containerCheck', window: 'container', label: 'a-roslyn', argv: ['pgrep', '-f', '[M]icrosoft.CodeAnalysis.LanguageServer'], expectExit: 0 },
      { step: 'deleteFile', window: 'container', path: LANG_FILE },
    ]);
    // definition.character points at the first letter of `Compute` on line 5 (0-based).
    expect(LANG_CHECK.split('\n')[5].indexOf('Compute')).toBe(22);
    // The second no-download check: at the end of the second session, right before its secretScan.
    expect(steps[lastScan - 1]).toEqual(NO_OMNISHARP);
  });

  it('the second session opens the canary test, runs the tests, then debugs Program.cs once and its inputs', () => {
    const open = steps.findIndex((s) => s.step === 'openFile');
    expect(open).toBe(steps.findIndex((s) => s.label === 'b9-bundle-installed') + 5);
    expect(steps.slice(open, open + 4)).toEqual([
      { step: 'openFile', window: 'container', path: 'test/Canary.cs' },
      { step: 'runTests', window: 'container', discoverMs: 120000, timeoutMs: 1800000, continueOnFail: true },
      DEBUG,
      { step: 'debugInputs', window: 'container', config: 'm3b-csharp', file: APP, line: 9, timeoutMs: 900000 },
    ]);
    expect(steps.filter((s, i) => i > firstStop && s.step === 'debugRun').length).toBe(1);
    const lines = read(APP).split(/\r?\n/);
    expect(lines[8]).toMatch(/^\s*int answer = Compute\(\);/);
    expect(lines[9]).toContain('answer');
  });

  it("the csharp queue's B4 packs the own package, then scans the nuget volume twice", () => {
    const inputs = steps.findIndex((s) => s.step === 'debugInputs');
    // The same host scans as the Java queue, on the nuget volume; --ulimit core=1 included (AGENTS.md).
    const javaScans = raw('queue-java.json').filter((s) => s.step === 'hostCheck');
    const hostArgv = javaScans[0].argv?.map((a) => a.replace('{{devCacheVolume:maven}}', '{{devCacheVolume:nuget}}'));
    expect(hostArgv).toContain('{{devCacheVolume:nuget}}:/v:ro');
    expect(hostArgv).toContain('core=1');
    expect(javaScans[1].argv).toEqual(javaScans[0].argv);
    expect(steps.slice(inputs + 1, inputs + 5)).toEqual([
      {
        step: 'containerCheck',
        window: 'container',
        label: 'b4-pack-restore',
        argv: ['bash', '-lc', 'cd /workspace && dotnet pack lib -c Release -o /tmp/m3b-feed -p:PackageVersion=0.1.0 && dotnet restore use'],
        expectExit: 0,
        timeoutMs: 1800000,
        continueOnFail: true,
      },
      {
        step: 'containerCheck',
        window: 'container',
        label: 'b4-own-package-on-tmpfs',
        argv: ['sh', '-c', "[ -d /root/.nuget/packages/m3b.lib/0.1.0 ] && ! find /root/.local/share/NuGet/http-cache -iname '*m3b.lib*' | grep -q ."],
        expectExit: 0,
        continueOnFail: true,
      },
      { step: 'hostCheck', window: 'container', label: 'b4-cache-scan', argv: hostArgv, stdin: 'canary', expectExit: 0, timeoutMs: 1800000, continueOnFail: true },
      { step: 'hostCheck', window: 'container', label: 'b4-cache-scan-test', argv: hostArgv, stdin: 'canaryTest', expectExit: 0, timeoutMs: 1800000, continueOnFail: true },
    ]);
    // B10 follows B4, then the no-download check and the scan.
    expect(steps[inputs + 5]).toEqual({
      step: 'containerCheck',
      window: 'container',
      label: 'b10-csharp-source',
      argv: ['sh', '-c', '{{file:csharp-source.sh}}', 'sh', '{{csharpPin}}'],
      expectExit: 0,
      continueOnFail: true,
    });
    expect(inputs + 6).toBe(lastScan - 1);
  });

  it('the fixture packs M3b.Lib with the canary folder as embedded resources and restores it from the local feed only', () => {
    // A string constant would sit in the DLL as UTF-16, which the byte scan of cache-scan.py does not find.
    const lib = read('lib/Lib.csproj');
    expect(lib).toContain('<PackageId>M3b.Lib</PackageId>');
    expect(lib).toContain('<EmbeddedResource Include="m3b/*.txt" />');
    expect(existsSync(join(fixture, 'lib', 'm3b', '.gitkeep'))).toBe(true);
    expect(read('use/Use.csproj')).toContain('<PackageReference Include="M3b.Lib" Version="0.1.0" />');
    const config = read('use/nuget.config');
    expect(config).toContain('<add key="m3b-feed" value="/tmp/m3b-feed" />');
    expect(config).toContain('<add key="nuget.org" value="https://api.nuget.org/v3/index.json" />');
    // Source mapping: M3b.* comes only from the local feed, so nuget.org is never asked for it (no lookalike package,
    // nothing about it in the HTTP cache).
    expect(config).toMatch(/<packageSource key="m3b-feed">\s*<package pattern="M3b\.\*" \/>\s*<\/packageSource>/);
  });

  it('the fixture solution leaves out use, which restores only after B4 packs its package', () => {
    const slnx = read('M3b.slnx');
    for (const p of ['app/App.csproj', 'test/Test.csproj', 'serve/Serve.csproj', 'lib/Lib.csproj']) expect(slnx).toContain(`<Project Path="${p}" />`);
    expect(slnx).not.toContain('use/');
  });

  it('the fixture test project is the SDK template without coverlet, and references app', () => {
    const test = read('test/Test.csproj');
    expect(test).toContain('<PackageReference Include="Microsoft.NET.Test.Sdk" Version="17.14.1" />');
    expect(test).toContain('<PackageReference Include="xunit" Version="2.9.3" />');
    expect(test).toContain('<PackageReference Include="xunit.runner.visualstudio" Version="3.1.4" />');
    expect(test).toContain('<Using Include="Xunit" />');
    expect(test).toContain('<ProjectReference Include="../app/App.csproj" />');
    expect(test).not.toContain('coverlet');
  });

  it('the fixture launches app/bin/Debug/net10.0/App.dll with coreclr after building app', () => {
    const launch = JSON.parse(read('.vscode/launch.json')) as { version: string; configurations: Record<string, unknown>[] };
    expect(launch.version).toBe('0.2.0');
    expect(launch.configurations).toEqual([
      {
        name: 'm3b-csharp',
        type: 'coreclr',
        request: 'launch',
        program: '${workspaceFolder}/app/bin/Debug/net10.0/App.dll',
        cwd: '${workspaceFolder}',
        preLaunchTask: 'm3b-build-app',
        console: 'internalConsole',
      },
    ]);
    const { tasks } = JSON.parse(read('.vscode/tasks.json')) as { tasks: { label: string; command: string }[] };
    expect(tasks.find((t) => t.label === 'm3b-build-app')?.command).toBe('dotnet build app');
    expect(read(MARKER)).toBe(MARKER_V1);
  });

  it('the fixture uses the csharp image with the nuget cache and ignores bin/ and obj/', () => {
    const yml = read('schrodinger.yml').split(/\r?\n/);
    expect(yml).toContain('devImage: csharp');
    expect(yml).toContain('  caches: [nuget]');
    const ignore = read('.gitignore').split(/\r?\n/);
    expect(ignore).toContain('bin/');
    expect(ignore).toContain('obj/');
  });

  // The full queue leaves the clone at m3b-v2 and may leave LangCheck.cs, whose build error would stop the debug's
  // preLaunchTask (M5-B3 B5 queue). rm -f exits 0 whether or not the file is there.
  it('the csharp B5 queue restores the v1 marker and removes the check file before watching', () => {
    const b5 = raw('queue-b5-csharp.json');
    const q = parseQueue(JSON.parse(fill(readFileSync(join(e2e, 'm3b', 'queue-b5-csharp.json'), 'utf8'))));
    expect(q.steps.length).toBe(b5.length);
    expect(b5).toEqual([
      { step: 'startEditing', window: 'local', account: 'dev1', switchTimeoutMs: 1800000 },
      { step: 'waitFor', window: 'container', condition: { kind: 'wsEngineRunning' }, timeoutMs: 900000 },
      { step: 'writeFile', window: 'container', path: MARKER, content: MARKER_V1 },
      { step: 'containerCheck', window: 'container', label: 'b5-no-lang-check', argv: ['rm', '-f', `/workspace/${LANG_FILE}`], expectExit: 0 },
      { step: 'runTask', window: 'container', label: 'm3b-watch', timeoutMs: 180000, detach: true },
      { step: 'portCheck', window: 'container', port: 8772, timeoutMs: 180000, expectBody: 'm3b-v1' },
      { ...DEBUG, timeoutMs: 600000, keepStopped: true },
      { step: 'mark', window: 'container', label: 'b5-ready' },
      { step: 'wait', window: 'container', ms: 1500000 },
    ]);
  });

  // Design 8: languages share the extension volume, so a Go run after the C# one checks that Roslyn stayed out.
  it('queue-go has a-no-roslyn in the container window', () => {
    const go = raw('queue-go.json');
    const scan = go.map((s) => s.step).lastIndexOf('secretScan');
    expect(go[scan - 1]).toEqual({
      step: 'containerCheck',
      window: 'container',
      label: 'a-no-roslyn',
      argv: ['sh', '-c', "! pgrep -f '[M]icrosoft.CodeAnalysis.LanguageServer'"],
      expectExit: 0,
      continueOnFail: true,
    });
  });
});

// M3-B follow-up (2026-11-29): after B11's stopEditing, the window that came up without the clone read the step that
// switched windows (10) but an older progress value (9), and waited for a container window that never came.
describe('resumeAt', () => {
  it('starts where the progress says when no step switched windows', () => {
    expect(resumeAt(undefined, undefined)).toBe(0);
    expect(resumeAt(5, undefined)).toBe(5);
  });

  it('never goes back to or before the step that switched windows', () => {
    expect(resumeAt(11, 10)).toBe(11);
    expect(resumeAt(9, 10)).toBe(11);
    expect(resumeAt(undefined, 3)).toBe(4);
  });
});

// M4 Task 8: the comparison and merge measurement steps (design chapter 8).
describe('M4 harness steps (Task 8)', () => {
  const one = (step: Record<string, unknown>) => parseQueue({ runId: 'x', steps: [step] }).steps[0];
  const bad = (step: Record<string, unknown>) => at(() => parseQueue({ runId: 'x', steps: [step] }));
  const SHA = 'ab'.repeat(32);

  it('parses the nine new steps', () => {
    expect(one({ step: 'hostGit', window: 'container', args: ['commit', '-m', 'm4 e1 base'] })).toEqual({
      step: 'hostGit',
      window: 'container',
      args: ['commit', '-m', 'm4 e1 base'],
    });
    expect(one({ step: 'hostGit', args: ['pull', '--no-rebase'], expectExit: 1 })).toEqual({ step: 'hostGit', args: ['pull', '--no-rebase'], expectExit: 1 });
    expect(one({ step: 'gitSummary', expect: { conflicts: 2, changes: 0, untracked: 0, unreadable: 0, quickDiffServed: 1 }, timeoutMs: 60000 })).toEqual({
      step: 'gitSummary',
      expect: { conflicts: 2, changes: 0, untracked: 0, unreadable: 0, quickDiffServed: 1 },
      timeoutMs: 60000,
    });
    expect(one({ step: 'gitSummary', expect: { quickDiffServed: 1 }, timeoutMs: 1000 })).toEqual({ step: 'gitSummary', expect: { quickDiffServed: 1 }, timeoutMs: 1000 });
    expect(one({ step: 'gitOpen', path: 'dir with space/a#b?.txt', side: 'head', sha256: SHA, timeoutMs: 60000 })).toEqual({
      step: 'gitOpen',
      path: 'dir with space/a#b?.txt',
      side: 'head',
      sha256: SHA,
      timeoutMs: 60000,
    });
    // Without sha256 only the tab is checked: a file holding a canary line has no fixed hash.
    expect(one({ step: 'gitOpen', path: 'notes.txt', side: 'ours', timeoutMs: 60000 })).toEqual({ step: 'gitOpen', path: 'notes.txt', side: 'ours', timeoutMs: 60000 });
    expect(one({ step: 'gitOpen', path: '%41.txt', side: 'theirs', timeoutMs: 1000 })).toMatchObject({ side: 'theirs' });
    for (const action of ['merge', 'markResolved', 'keepRemaining', 'deleteFile']) {
      expect(one({ step: 'gitAction', action, path: 'src/main.txt', timeoutMs: 120000 })).toEqual({ step: 'gitAction', action, path: 'src/main.txt', timeoutMs: 120000 });
    }
    for (const which of ['current', 'incoming', 'both']) {
      expect(one({ step: 'acceptConflicts', path: 'src/main.txt', which })).toEqual({ step: 'acceptConflicts', path: 'src/main.txt', which });
    }
    for (const channel of ['head', 'ours', 'theirs', 'name']) {
      expect(one({ step: 'writeCanaryLine', path: 'notes.txt', channel })).toEqual({ step: 'writeCanaryLine', path: 'notes.txt', channel });
    }
    expect(one({ step: 'writeCanaryLine', path: 'names', channel: 'name', open: true })).toEqual({ step: 'writeCanaryLine', path: 'names', channel: 'name', open: true });
    expect(one({ step: 'plantHost', window: 'container' })).toEqual({ step: 'plantHost', window: 'container' });
    expect(one({ step: 'unplantHost' })).toEqual({ step: 'unplantHost' });
    expect(one({ step: 'markerCheck', expect: 'none' })).toEqual({ step: 'markerCheck', expect: 'none' });
    expect(one({ step: 'markerCheck', expect: 'some', control: true })).toEqual({ step: 'markerCheck', expect: 'some', control: true });
    expect(one({ step: 'markerCheck', expect: 'none', minStaged: 2 })).toEqual({ step: 'markerCheck', expect: 'none', minStaged: 2 });
    expect(one({ step: 'markerCheck', expect: 'none', minStaged: 0 })).toEqual({ step: 'markerCheck', expect: 'none', minStaged: 0 });
  });

  // Grok review of PR #127 (H4): `stagedMatches` holds with nothing staged, so a check can require staged paths.
  it('markerCheck minStaged is a non-negative integer', () => {
    for (const minStaged of [-1, 1.5, '2', true, null, 1_000_001]) {
      expect(bad({ step: 'markerCheck', expect: 'none', minStaged })).toBe('steps.0.minStaged');
    }
  });

  it('takes a 64-digit lowercase hex m4Seed and the M4 scan values', () => {
    const q = parseQueue({
      runId: 'm4',
      m4Seed: SHA,
      steps: [{ step: 'secretScan', values: ['m4Canary', 'm4CanaryName'], targets: [{ kind: 'profile', label: 'logs', dir: 'logs' }] }],
    });
    expect(q.m4Seed).toBe(SHA);
    expect(q.steps[0]).toMatchObject({ values: ['m4Canary', 'm4CanaryName'] });
    expect(parseQueue({ runId: 'm4', steps: [] }).m4Seed).toBeUndefined();
    for (const seed of ['ab'.repeat(31), 'AB'.repeat(32), 'g'.repeat(64), 'ab'.repeat(33), 5]) {
      expect(at(() => parseQueue({ runId: 'x', m4Seed: seed, steps: [] }))).toBe('root.m4Seed');
    }
  });

  it('writeCanaryLine and markerCheck take their fixed values only', () => {
    expect(bad({ step: 'writeCanaryLine', path: 'notes.txt', channel: 'base' })).toBe('steps.0.channel');
    expect(bad({ step: 'writeCanaryLine', path: 'notes.txt', channel: 'HEAD' })).toBe('steps.0.channel');
    expect(bad({ step: 'writeCanaryLine', path: 'notes.txt' })).toBe('steps.0.channel');
    expect(bad({ step: 'writeCanaryLine', path: '../x', channel: 'head' })).toBe('steps.0.path');
    // Opening is for the name canary file (E4's positive control) only.
    expect(bad({ step: 'writeCanaryLine', path: 'notes.txt', channel: 'head', open: true })).toBe('steps.0.open');
    expect(bad({ step: 'writeCanaryLine', path: 'names', channel: 'name', open: false })).toBe('steps.0.open');
    expect(bad({ step: 'writeCanaryLine', path: 'notes.txt', channel: 'head', value: 'secret' })).toBe('steps.0.value');
    expect(bad({ step: 'markerCheck', expect: 'all' })).toBe('steps.0.expect');
    expect(bad({ step: 'markerCheck' })).toBe('steps.0.expect');
    expect(bad({ step: 'markerCheck', expect: 'none', control: false })).toBe('steps.0.control');
    expect(bad({ step: 'markerCheck', expect: 'none', control: 'yes' })).toBe('steps.0.control');
  });

  it('hostGit refuses subcommands outside the list', () => {
    expect(HOST_GIT_COMMANDS).toEqual(['add', 'commit', 'push', 'pull', 'fetch', 'merge', 'rebase', 'cherry-pick', 'checkout', 'switch', 'reset', 'rm', 'config', 'worktree', 'restore']);
    for (const first of HOST_GIT_COMMANDS) expect(one({ step: 'hostGit', args: [first] })).toEqual({ step: 'hostGit', args: [first] });
    for (const first of ['gc', '-c', '--exec-path', '--exec-path=/tmp', '-C', 'COMMIT', 'Add', 'clone', 'daemon', 'submodule', 'filter-branch', '', 'restore\0']) {
      expect(bad({ step: 'hostGit', args: [first, 'x'] })).toBe('steps.0.args');
    }
    expect(bad({ step: 'hostGit', args: [] })).toBe('steps.0.args');
    expect(bad({ step: 'hostGit', args: 'commit' })).toBe('steps.0.args');
    expect(bad({ step: 'hostGit' })).toBe('steps.0.args');
    expect(bad({ step: 'hostGit', args: ['commit', 'a\u0000b'] })).toBe('steps.0.args');
    expect(bad({ step: 'hostGit', args: ['commit', 5] })).toBe('steps.0.args');
    expect(bad({ step: 'hostGit', args: ['add', ...Array.from({ length: 64 }, () => 'x')] })).toBe('steps.0.args');
    expect(bad({ step: 'hostGit', args: ['commit'], expectExit: 256 })).toBe('steps.0.expectExit');
    expect(bad({ step: 'hostGit', args: ['commit'], cwd: 'C:\\x' })).toBe('steps.0.cwd');
  });

  it('rejects malformed git steps by field name', () => {
    expect(bad({ step: 'gitSummary', expect: {}, timeoutMs: 1000 })).toBe('steps.0.expect');
    expect(bad({ step: 'gitSummary', expect: { conflict: 1 }, timeoutMs: 1000 })).toBe('steps.0.expect.conflict');
    expect(bad({ step: 'gitSummary', expect: { changes: -1 }, timeoutMs: 1000 })).toBe('steps.0.expect.changes');
    expect(bad({ step: 'gitSummary', expect: { changes: 1.5 }, timeoutMs: 1000 })).toBe('steps.0.expect.changes');
    expect(bad({ step: 'gitSummary', expect: [1], timeoutMs: 1000 })).toBe('steps.0.expect');
    expect(bad({ step: 'gitSummary', expect: { changes: 1 } })).toBe('steps.0.timeoutMs');
    expect(bad({ step: 'gitOpen', path: 'a', side: 'base', timeoutMs: 1000 })).toBe('steps.0.side');
    expect(bad({ step: 'gitOpen', path: 'a', side: 'head', sha256: 'AB'.repeat(32), timeoutMs: 1000 })).toBe('steps.0.sha256');
    expect(bad({ step: 'gitOpen', path: '/workspace/a', side: 'head', timeoutMs: 1000 })).toBe('steps.0.path');
    expect(bad({ step: 'gitOpen', path: 'a', side: 'head', timeoutMs: 10 })).toBe('steps.0.timeoutMs');
    expect(bad({ step: 'gitAction', action: 'commit', path: 'a', timeoutMs: 1000 })).toBe('steps.0.action');
    expect(bad({ step: 'gitAction', action: 'merge', path: 'a', timeoutMs: 1000, confirmed: false })).toBe('steps.0.confirmed');
    expect(bad({ step: 'gitAction', action: 'merge', path: 'a' })).toBe('steps.0.timeoutMs');
    expect(bad({ step: 'acceptConflicts', path: 'a', which: 'theirs' })).toBe('steps.0.which');
    expect(bad({ step: 'acceptConflicts', path: 'a' })).toBe('steps.0.which');
    expect(bad({ step: 'plantHost', marker: 'C:\\x' })).toBe('steps.0.marker');
    expect(bad({ step: 'unplantHost', path: 'a' })).toBe('steps.0.path');
  });
});

describe('M4 harness helpers (Task 8)', () => {
  const SEED = '0123456789abcdef'.repeat(4);

  // Grok review of PR #127 (H2): every git the harness starts drops what could point it at another repository; the
  // user's own git (`hostGit`) is otherwise as it is, with nothing waiting for a person.
  it('harnessGitEnv drops repository pointers and sets the scripted editor variables once', () => {
    const env = harnessGitEnv({
      PATH: '/bin',
      GIT_DIR: '/elsewhere/.git',
      Git_Work_Tree: '/elsewhere',
      GIT_COMMON_DIR: 'c',
      GIT_NAMESPACE: 'ns',
      GIT_CEILING_DIRECTORIES: '/x',
      GIT_CONFIG_COUNT: '1',
      GIT_CONFIG_KEY_0: 'core.hooksPath',
      GIT_CONFIG_VALUE_0: '/h',
      GIT_CONFIG_PARAMETERS: "'a.b'='c'",
      git_editor: 'vim',
      GIT_SSH_COMMAND: 'ssh -i k',
    });
    expect(env).toEqual({
      PATH: '/bin',
      GIT_SSH_COMMAND: 'ssh -i k',
      GIT_EDITOR: 'true',
      GIT_SEQUENCE_EDITOR: 'true',
      GIT_MERGE_AUTOEDIT: 'no',
      GIT_TERMINAL_PROMPT: '0',
    });
  });

  // Grok review of PR #127 (H1): `--git-path hooks` follows `core.hooksPath`, which a global config may point anywhere.
  it('cloneHooksFolder is the common git dir’s own hooks folder, resolved against the clone', () => {
    const clone = resolve('/work/clones/a');
    expect(cloneHooksFolder(clone, '.git\n')).toBe(join(clone, '.git', 'hooks'));
    const common = join(clone, '.git');
    expect(cloneHooksFolder(resolve('/work/clones/wt'), `${common}\r\n`)).toBe(join(common, 'hooks'));
    expect(cloneHooksFolder(clone, '')).toBeUndefined();
    expect(cloneHooksFolder(clone, '\n')).toBeUndefined();
  });

  it('insideFolder holds for a path under the folder only', () => {
    const git = resolve('/work/a/.git');
    expect(insideFolder(git, join(git, 'hooks'))).toBe(true);
    expect(insideFolder(git, join(git, 'hooks', 'post-index-change'))).toBe(true);
    expect(insideFolder(git, git)).toBe(false);
    expect(insideFolder(git, resolve('/work/a/.gitx/hooks'))).toBe(false);
    expect(insideFolder(git, join(git, '..', 'hooks'))).toBe(false);
    expect(insideFolder(git, resolve('/home/me/.githooks'))).toBe(false);
  });

  // Grok review of PR #127 (H4).
  it('markerCheckResult: none needs no marker, matching blobs and at least minStaged staged paths', () => {
    const none = { expect: 'none' as const, markers: 0, stagedMatches: true, controlExit: undefined };
    expect(markerCheckResult({ ...none, staged: 0 })).toEqual({ ok: true });
    expect(markerCheckResult({ ...none, staged: 0, minStaged: 2 })).toEqual({ ok: false, stagedEnough: false });
    expect(markerCheckResult({ ...none, staged: 2, minStaged: 2 })).toEqual({ ok: true, stagedEnough: true });
    expect(markerCheckResult({ ...none, staged: 3, minStaged: 2, markers: 1 })).toEqual({ ok: false, stagedEnough: true });
    expect(markerCheckResult({ ...none, staged: 3, minStaged: 2, stagedMatches: false })).toEqual({ ok: false, stagedEnough: true });
    const some = { expect: 'some' as const, stagedMatches: undefined, staged: 1 };
    expect(markerCheckResult({ ...some, markers: 2, controlExit: 0 })).toEqual({ ok: true });
    expect(markerCheckResult({ ...some, markers: 0, controlExit: 0 })).toEqual({ ok: false });
    expect(markerCheckResult({ ...some, markers: 2, controlExit: null })).toEqual({ ok: false });
    expect(markerCheckResult({ ...some, markers: 2, controlExit: undefined, minStaged: 2 })).toEqual({ ok: false, stagedEnough: false });
  });

  it('derives one 64-digit canary per channel from the seed, never the seed itself', () => {
    const values = (['head', 'ours', 'theirs', 'name'] as const).map((c) => m4DerivedCanary(SEED, c));
    expect(values[0]).toBe(createHash('sha256').update(`${SEED}:head`).digest('hex'));
    expect(new Set(values).size).toBe(4);
    for (const v of values) {
      expect(v).toMatch(/^[0-9a-f]{64}$/);
      expect(v).not.toBe(SEED);
    }
    expect(m4DerivedCanary('f'.repeat(64), 'head')).not.toBe(values[0]);
  });

  it('gitBlobId hashes like git hash-object for both object formats', () => {
    // `printf 'hello\n' | git hash-object --stdin`, in a SHA-1 and in a SHA-256 repository (git 2.56).
    expect(gitBlobId(Buffer.from('hello\n'), 'sha1')).toBe('ce013625030ba8dba906f756967f9e9ca394464a');
    expect(gitBlobId(Buffer.from('hello\n'), 'sha256')).toBe('2cf8d83d9ee29543b34a87727421fdecb7e3f3a183d337639025de576db9ebb4');
  });

  it('parseCachedRaw keeps the staged blobs of added, modified and type-changed paths', () => {
    const a = 'a'.repeat(40);
    const b = 'b'.repeat(40);
    const z = '0'.repeat(40);
    const raw = Buffer.from(
      [
        `:100644 100644 ${a} ${b} M`,
        'enc/one',
        `:000000 100644 ${z} ${a} A`,
        'two',
        `:100644 000000 ${a} ${z} D`,
        'gone',
        `:000000 000000 ${z} ${z} U`,
        'conflict',
        `:120000 100644 ${a} ${b} T`,
        'link',
        `:000000 100644 ${z} ${z} A`,
        'intent-to-add',
        '',
      ].join('\0'),
    );
    expect(parseCachedRaw(raw)).toEqual([
      { path: 'enc/one', oid: b },
      { path: 'two', oid: a },
      { path: 'link', oid: b },
    ]);
    expect(parseCachedRaw(Buffer.alloc(0))).toEqual([]);
    expect(parseCachedRaw(Buffer.from(`:100644 100644 ${a} ${b} M\0no-terminator`))).toBeUndefined();
    expect(parseCachedRaw(Buffer.from('garbage\0path\0'))).toBeUndefined();
    expect(parseCachedRaw(Buffer.from(`:100644 100644 ${a} ${b} M\0../escape\0`))).toBeUndefined();
  });

  it('countConflictMarkers counts marker lines of both conflict styles', () => {
    expect(countConflictMarkers('a\n<<<<<<< HEAD\nb\n=======\nc\n>>>>>>> incoming\n')).toBe(3);
    expect(countConflictMarkers('<<<<<<< HEAD\r\nb\r\n||||||| base\r\nx\r\n=======\r\nc\r\n>>>>>>> incoming')).toBe(4);
    expect(countConflictMarkers('a\nb\n')).toBe(0);
    // Not at the start of a line, or longer runs used as text, are not markers.
    expect(countConflictMarkers('x <<<<<<< HEAD\n========\n')).toBe(0);
  });

  it('readGitSummary keeps counts only and summaryMatches needs an available state', () => {
    const s = readGitSummary({ seq: 3, available: true, conflicts: 2, changes: 1, untracked: 0, renamed: 0, unreadable: 0, quickDiffServed: 4, pairNotices: 0, staged: 0, extra: 'x' });
    expect(s).toEqual({ seq: 3, available: true, conflicts: 2, changes: 1, untracked: 0, renamed: 0, unreadable: 0, quickDiffServed: 4, pairNotices: 0, staged: 0 });
    expect(readGitSummary({ available: true, conflicts: '2' })).toBeUndefined();
    // M10: `seq` is kept when it is a count, and dropped (not the whole answer) otherwise.
    const counts = { available: true, conflicts: 0, changes: 0, untracked: 0, renamed: 0, unreadable: 0, quickDiffServed: 0, pairNotices: 0, staged: 0 };
    expect(readGitSummary({ ...counts, seq: -1 })).toEqual(counts);
    expect(readGitSummary({ ...counts, seq: '3' })).toEqual(counts);
    expect(readGitSummary(undefined)).toBeUndefined();
    expect(summaryMatches(s!, { conflicts: 2, changes: 1 })).toBe(true);
    expect(summaryMatches(s!, { conflicts: 1 })).toBe(false);
    // quickDiffServed is a lower bound.
    expect(summaryMatches(s!, { quickDiffServed: 1 })).toBe(true);
    expect(summaryMatches(s!, { quickDiffServed: 5 })).toBe(false);
    // Zero counts before the first state are not a match.
    const before = readGitSummary({ seq: 0, available: false, conflicts: 0, changes: 0, untracked: 0, renamed: 0, unreadable: 0, quickDiffServed: 0, pairNotices: 0, staged: 0 })!;
    expect(summaryMatches(before, { changes: 0 })).toBe(false);
  });

  it('gitActionResult passes only a well-formed outcome that did the action', () => {
    expect(gitActionResult('merge', 'written')).toEqual({ ok: true, outcome: 'written' });
    expect(gitActionResult('merge', 'stale')).toEqual({ ok: false, outcome: 'stale' });
    expect(gitActionResult('merge', 'D:\\secret')).toEqual({ ok: false, outcome: 'invalid' });
    expect(gitActionResult('merge', { resolved: 1 })).toEqual({ ok: false, outcome: 'invalid' });
    const done = { resolved: 1, failed: 0, refused: 0, unsettled: 0 };
    expect(gitActionResult('markResolved', done)).toEqual({ ok: true, outcome: done });
    expect(gitActionResult('keepRemaining', { ...done, unsettled: 1, resolved: 0 })).toEqual({ ok: false, outcome: { ...done, unsettled: 1, resolved: 0 } });
    expect(gitActionResult('deleteFile', { ...done, failed: 1 })).toEqual({ ok: false, outcome: { ...done, failed: 1 } });
    expect(gitActionResult('markResolved', { error: 'busy' })).toEqual({ ok: false, outcome: { error: 'busy' } });
    expect(gitActionResult('markResolved', { error: 'D:\\x' })).toEqual({ ok: false, outcome: 'invalid' });
    expect(gitActionResult('markResolved', { resolved: 1, failed: 0, refused: 0, unsettled: 0, path: 'secret' })).toEqual({ ok: true, outcome: done });
    expect(gitActionResult('markResolved', 'written')).toEqual({ ok: false, outcome: 'invalid' });
  });

  it('plantCommands writes markers under the marker folder and refuses a quote in its path', () => {
    const p = plantCommands('C:\\Temp\\sbuild-e2e\\m3b\\m4-marker');
    for (const text of [p.fsmonitor, p.clean, p.hook]) expect(text).toContain("'C:/Temp/sbuild-e2e/m3b/m4-marker/");
    // The clean filter passes the content through: the planted filter must not change what a control commits.
    expect(p.clean.trimEnd().endsWith('cat')).toBe(true);
    expect(p.hook.startsWith('#!/bin/sh\n')).toBe(true);
    expect(p.attributes).toBe('* filter=mark\n');
    expect(() => plantCommands("C:\\it's\\m4-marker")).toThrow();
  });
});

// M4 Task 8: the measurement queues (scripts/e2e/m4/queue-*.json), one per window in Task 9's E1–E8 order. Each must
// pass the real parser with stand-ins for the driver's placeholders.
describe('M4 queue templates', () => {
  const dir = join(__dirname, '..', '..', '..', 'scripts', 'e2e', 'm4');
  const files = existsSync(dir) ? readdirSync(dir).filter((f) => /^queue-.*\.json$/.test(f)).sort() : [];
  const fill = (text: string) =>
    text
      .replace(/"\{\{num:[A-Za-z]+\}\}"/g, '0')
      .replace(/\{\{projectId\}\}/g, '00000000-0000-4000-8000-000000000000')
      .replace(/\{\{m4Seed\}\}/g, 'ab'.repeat(32))
      .replace(/\{\{(clone|repo|work|appData|localAppData|temp|m4Fixture)\}\}/g, '/m4/stand-in')
      .replace(/\{\{[A-Za-z]+(:[a-z]+)?\}\}/g, 'x');
  const parsed = () => files.map((f) => ({ f, q: parseQueue(JSON.parse(fill(readFileSync(join(dir, f), 'utf8')))) }));

  it('there is one template per window, in the window order of E1–E8', () => {
    expect(files).toEqual([
      'queue-01-a-e1-e2.json',
      'queue-02-b-e3-theirs.json',
      'queue-03-a-e3-ours-e6.json',
      'queue-04-b-e3-check-theirs-diff3.json',
      'queue-05-a-e3-ours-diff3.json',
      'queue-06-b-e3-check-theirs-rebase.json',
      'queue-07-a-e3-ours-rebase.json',
      'queue-08-b-e3-check.json',
      'queue-09-scan-e4-e7.json',
      'queue-10-a-e5-rekey.json',
      'queue-11-a-e5-destroyed.json',
      'queue-12-wt-e8.json',
    ]);
  });
  for (const f of files) {
    it(`${f} parses`, () => {
      const q = parseQueue(JSON.parse(fill(readFileSync(join(dir, f), 'utf8'))));
      expect(q.steps.length).toBeGreaterThan(0);
    });
  }
  it('every queue that writes or scans an M4 canary carries the seed', () => {
    for (const { f, q } of parsed()) {
      const usesSeed = q.steps.some(
        (s) => s.step === 'writeCanaryLine' || (s.step === 'secretScan' && s.values.some((v) => v === 'm4Canary' || v === 'm4CanaryName')),
      );
      expect(usesSeed && q.m4Seed === undefined, f).toBe(false);
    }
  });
  // Measured 2026-12-06 (queue 11): `sbuild.git.open` returns false until the git model has its first status, and a
  // new window has none. A `gitSummary` waits for it.
  it('every gitOpen and gitAction in a new window comes after a gitSummary', () => {
    for (const { f, q } of parsed()) {
      let ready = false;
      q.steps.forEach((s, i) => {
        if (s.step === 'startEditing' || s.step === 'stopEditing' || (s.step === 'command' && s.id === 'sbuild.importCode')) ready = false;
        if (s.step === 'gitSummary') ready = true;
        if (s.step === 'gitOpen' || s.step === 'gitAction') expect(ready, `${f} step ${i}`).toBe(true);
      });
    }
  });
  // Grok review of PR #127 (H4): a `none` check after paths were marked resolved must see them staged.
  it('a markerCheck none after markResolved requires at least the resolved paths staged', () => {
    let checked = 0;
    for (const { f, q } of parsed()) {
      let resolved = 0;
      q.steps.forEach((s, i) => {
        if (s.step === 'gitAction' && s.action === 'markResolved') resolved += 1;
        if (s.step !== 'markerCheck') return;
        if (s.expect === 'none' && resolved > 0) {
          expect(s.minStaged ?? 0, `${f} step ${i}`).toBeGreaterThanOrEqual(resolved);
          checked += 1;
        }
        resolved = 0;
      });
    }
    expect(checked).toBeGreaterThan(0);
  });
});

// Grok review of PR #106: a forwarded URI without a port must not fall back to 80.
describe('forwardedPort (Task 9)', () => {
  it('reads an explicit port only', () => {
    expect(forwardedPort('http://127.0.0.1:9000/')).toBe(9000);
    expect(forwardedPort('http://localhost:8765')).toBe(8765);
    expect(forwardedPort('http://127.0.0.1/')).toBeUndefined();
    expect(forwardedPort('not a url')).toBeUndefined();
  });
});

// M7 Task 10: R3 calls the host's repo apply command directly and plants a junction in the clone from the host.
describe('M7 harness steps (Task 10)', () => {
  const one = (step: Record<string, unknown>) => parseQueue({ runId: 'x', steps: [step] }).steps[0];
  const bad = (step: Record<string, unknown>) => at(() => parseQueue({ runId: 'x', steps: [step] }));
  const NAME = 'a'.repeat(28);

  it('repoApply takes a label, raw ops and the result kinds or invalid', () => {
    const ops = [
      { op: 'mkdir', path: 'NOT-BASE32' },
      { op: 'mkdir', path: NAME },
    ];
    expect(one({ step: 'repoApply', window: 'container', label: 'r3-names', ops, expect: ['rejected', 'ok'] })).toEqual({
      step: 'repoApply',
      window: 'container',
      label: 'r3-names',
      ops,
      expect: ['rejected', 'ok'],
    });
    // Ops are passed as written: a shape the command refuses is the point of `invalid`.
    expect(one({ step: 'repoApply', label: 'r3-shape', ops: [{ op: 'explode' }], expect: 'invalid' })).toMatchObject({ expect: 'invalid' });
    for (const kind of ['ok', 'changed', 'rejected', 'failed', 'no-session']) {
      expect(one({ step: 'repoApply', label: 'k', ops: [{ op: 'prune', path: NAME }], expect: [kind] })).toMatchObject({ expect: [kind] });
    }
  });

  it('repoApply refuses an expect that does not fit its ops, and ops that are not a short list of objects', () => {
    const ops = [{ op: 'prune', path: NAME }];
    expect(bad({ step: 'repoApply', label: 'k', ops, expect: ['ok', 'ok'] })).toBe('steps.0.expect');
    expect(bad({ step: 'repoApply', label: 'k', ops, expect: [] })).toBe('steps.0.expect');
    expect(bad({ step: 'repoApply', label: 'k', ops, expect: ['unconfirmed'] })).toBe('steps.0.expect');
    expect(bad({ step: 'repoApply', label: 'k', ops, expect: 'ok' })).toBe('steps.0.expect');
    expect(bad({ step: 'repoApply', label: 'k', ops })).toBe('steps.0.expect');
    for (const wrong of [[], {}, 'x', [1], [null], [[]], Array.from({ length: 301 }, () => ({ op: 'prune', path: NAME }))]) {
      expect(bad({ step: 'repoApply', label: 'k', ops: wrong, expect: 'invalid' })).toBe('steps.0.ops');
    }
    expect(bad({ step: 'repoApply', label: '../k', ops, expect: ['ok'] })).toBe('steps.0.label');
    expect(bad({ step: 'repoApply', label: 'k', ops, expect: ['ok'], args: {} })).toBe('steps.0.args');
  });

  it('hostFiles counts the outbox too', () => {
    expect(one({ step: 'hostFiles', dir: 'outbox' })).toEqual({ step: 'hostFiles', dir: 'outbox' });
    expect(bad({ step: 'hostFiles', dir: 'repo' })).toBe('steps.0.dir');
  });

  it('plantJunction and unplantJunction take no fields; the junction name has the encrypted-name form', () => {
    expect(one({ step: 'plantJunction', window: 'container' })).toEqual({ step: 'plantJunction', window: 'container' });
    expect(one({ step: 'unplantJunction' })).toEqual({ step: 'unplantJunction' });
    expect(bad({ step: 'plantJunction', target: 'C:\\x' })).toBe('steps.0.target');
    expect(JUNCTION_NAME).toMatch(/^[a-z2-7]{28,255}$/);
  });

  it('repoApplyVerdict compares the kinds only', () => {
    expect(repoApplyVerdict({ results: [{ kind: 'rejected' }, { kind: 'ok' }] }, 2, ['rejected', 'ok'])).toEqual({ ok: true, got: ['rejected', 'ok'] });
    expect(repoApplyVerdict({ results: [{ kind: 'ok', levels: 1 }] }, 1, ['ok'])).toEqual({ ok: true, got: ['ok'] });
    expect(repoApplyVerdict({ results: [{ kind: 'changed' }] }, 1, ['ok'])).toEqual({ ok: false, got: ['changed'] });
    expect(repoApplyVerdict({ invalid: true }, 1, 'invalid')).toEqual({ ok: true, got: 'invalid' });
    expect(repoApplyVerdict({ invalid: true }, 1, ['ok'])).toEqual({ ok: false, got: 'invalid' });
    expect(repoApplyVerdict({ results: [{ kind: 'ok' }] }, 1, 'invalid')).toEqual({ ok: false, got: ['ok'] });
    // A wrong count or shape is neither.
    for (const answer of [{ results: [] }, { results: [{ kind: 'ok' }, { kind: 'ok' }] }, { results: [{ kind: 'odd' }] }, undefined, 'x']) {
      expect(repoApplyVerdict(answer, 1, ['ok'])).toEqual({ ok: false, got: 'malformed' });
    }
  });
});

// M8 Task 4 (design 5.6, 7.2): the Rust measurement runs on lldb-dap, never on a CodeLLDB left in the volume.
describe('M8 lldb-dap measurement (Task 4)', () => {
  const one = (step: Record<string, unknown>) => parseQueue({ runId: 'x', steps: [step] }).steps[0];
  const bad = (step: Record<string, unknown>) => at(() => parseQueue({ runId: 'x', steps: [step] }));
  const e2e = join(__dirname, '..', '..', '..', 'scripts', 'e2e');
  const fixture = join(e2e, 'fixtures', 'm3b', 'rust');
  const fill = (text: string) =>
    text
      .replace(/"\{\{file:[a-z0-9.-]+\}\}"/g, JSON.stringify('true'))
      .replace(/"\{\{num:[A-Za-z]+\}\}"/g, '0')
      .replace(/\{\{projectId\}\}/g, '00000000-0000-4000-8000-000000000000')
      .replace(/\{\{(clone|repo|work|appData|localAppData|temp|fixture:[a-z0-9-]+)\}\}/g, '/m3b/stand-in')
      .replace(/\{\{[A-Za-z]+(:[a-z]+)?\}\}/g, 'x');
  type RawStep = { step: string; window?: string; label?: string; argv?: string[]; id?: string; path?: string; content?: string; [key: string]: unknown };
  type RawQueue = { runId: string; importSource?: string; steps: RawStep[] };
  const rawQueue = (name: string) => JSON.parse(readFileSync(join(e2e, 'm3b', name), 'utf8')) as RawQueue;
  const VALUES = [
    { variable: 'text', expect: '"m3b-text"' },
    { variable: 'slice', expect: '"m3b"' },
    { variable: 'numbers', child: '[1]', expect: '7' },
  ];
  const VALUES_STEP = { step: 'debugValues', config: 'm3b-rust', file: 'src/main.rs', line: 33, values: VALUES, debugType: 'lldb-dap', timeoutMs: 900000 };
  const LENS_STEP = { step: 'lensDebug', file: 'src/main.rs', lensLine: 37, pick: 1, line: 22, debugType: 'lldb-dap', timeoutMs: 900000 };
  const RUN_STEP = { step: 'debugRun', config: 'm3b-rust', file: 'src/main.rs', line: 22, variable: 'answer', expect: '42', timeoutMs: 1800000 };

  it('debugValues parses', () => {
    expect(one(VALUES_STEP)).toEqual(VALUES_STEP);
    const { debugType: _, ...noType } = VALUES_STEP;
    expect(one(noType)).toEqual(noType);
    expect(one({ ...VALUES_STEP, values: [{ variable: 'note', child: 'text_1', expect: 'x' }] })).toMatchObject({ values: [{ variable: 'note', child: 'text_1', expect: 'x' }] });
    expect(bad({ ...VALUES_STEP, values: [] })).toBe('steps.0.values');
    expect(bad({ ...VALUES_STEP, values: Array.from({ length: 9 }, () => VALUES[0]) })).toBe('steps.0.values');
    expect(bad({ ...VALUES_STEP, values: 'text' })).toBe('steps.0.values');
    expect(bad({ ...VALUES_STEP, values: ['text'] })).toBe('steps.0.values.0');
    expect(bad({ ...VALUES_STEP, values: [{ variable: 'a-b', expect: '1' }] })).toBe('steps.0.values.0.variable');
    for (const child of ['[12345]', '[x]', '[]', '1x', 'a.b', '']) {
      expect(bad({ ...VALUES_STEP, values: [{ variable: 'v', child, expect: '1' }] })).toBe('steps.0.values.0.child');
    }
    expect(bad({ ...VALUES_STEP, values: [{ variable: 'v', expect: '' }] })).toBe('steps.0.values.0.expect');
    expect(bad({ ...VALUES_STEP, values: [{ variable: 'v', expect: 'a'.repeat(201) }] })).toBe('steps.0.values.0.expect');
    expect(bad({ ...VALUES_STEP, values: [{ variable: 'v', expect: '1', at: 2 }] })).toBe('steps.0.values.0.at');
    expect(bad({ ...VALUES_STEP, line: 0 })).toBe('steps.0.line');
    expect(bad({ ...VALUES_STEP, variable: 'text' })).toBe('steps.0.variable');
  });

  it('lensDebug parses', () => {
    expect(one(LENS_STEP)).toEqual(LENS_STEP);
    expect(one({ ...LENS_STEP, pick: 0 })).toMatchObject({ pick: 0 });
    expect(one({ ...LENS_STEP, pick: 9 })).toMatchObject({ pick: 9 });
    for (const pick of [-1, 10, 1.5, '1']) expect(bad({ ...LENS_STEP, pick })).toBe('steps.0.pick');
    expect(bad({ ...LENS_STEP, lensLine: 0 })).toBe('steps.0.lensLine');
    expect(bad({ ...LENS_STEP, line: 0 })).toBe('steps.0.line');
    expect(bad({ ...LENS_STEP, file: '../main.rs' })).toBe('steps.0.file');
    // The lens is picked from the editor's list; a command name is not taken (S3: the API lenses had none).
    expect(bad({ ...LENS_STEP, command: 'rust-analyzer.debugSingle' })).toBe('steps.0.command');
    expect(bad({ ...LENS_STEP, config: 'm3b-rust' })).toBe('steps.0.config');
  });

  it('closeEditors parses and takes no fields', () => {
    expect(one({ step: 'closeEditors', window: 'container' })).toEqual({ step: 'closeEditors', window: 'container' });
    expect(one({ step: 'closeEditors' })).toEqual({ step: 'closeEditors' });
    expect(bad({ step: 'closeEditors', path: 'src/main.rs' })).toBe('steps.0.path');
    expect(bad({ step: 'closeEditors', save: true })).toBe('steps.0.save');
  });

  it('debugType has one form on the three debug steps', () => {
    for (const base of [RUN_STEP, VALUES_STEP, LENS_STEP]) {
      for (const debugType of ['lldb-dap', 'go', 'coreclr', 'a'.repeat(64)]) expect(one({ ...base, debugType })).toMatchObject({ debugType });
      for (const debugType of ['Lldb', 'lldb dap', '', '-x', '1x', 'a'.repeat(65), 7]) expect(bad({ ...base, debugType })).toBe('steps.0.debugType');
    }
  });

  it('the Rust fixture launches through lldb-dap', () => {
    const launch = JSON.parse(readFileSync(join(fixture, '.vscode', 'launch.json'), 'utf8')) as { version: string; configurations: Record<string, unknown>[] };
    expect(launch.version).toBe('0.2.0');
    // Only these keys: initCommands or disableASLR would override the Machine settings, cargo is CodeLLDB's, and
    // rust-analyzer gives lldb-dap no sourceMap (spike S3).
    expect(launch.configurations.find((c) => c.name === 'm3b-rust')).toEqual({
      name: 'm3b-rust',
      type: 'lldb-dap',
      request: 'launch',
      program: '${workspaceFolder}/target/debug/m3b-rust-fixture',
      cwd: '${workspaceFolder}',
      preLaunchTask: 'm3b-build',
    });
    const { tasks } = JSON.parse(readFileSync(join(fixture, '.vscode', 'tasks.json'), 'utf8')) as { tasks: Record<string, unknown>[] };
    expect(tasks.find((t) => t.label === 'm3b-build')).toMatchObject({ type: 'shell', command: 'cargo build --bin m3b-rust-fixture' });
  });

  it('the Rust fixture has the lines the queue stops on', () => {
    const lines = readFileSync(join(fixture, 'src', 'main.rs'), 'utf8').split(/\r?\n/);
    const line = (n: number) => lines[n - 1]?.trim();
    expect(line(22)).toBe('let answer = 42;');
    expect(line(28)).toBe('fn show() -> usize {');
    expect(line(33)).toBe('text.len() + slice.len() + numbers.len() + maybe.unwrap_or(0) as usize');
    expect(line(37)).toBe('async fn main() {');
    expect(line(52)).toBe('fn adds() {');
    expect(line(53)).toBe('assert_eq!(add(2, 3), 5);');
    expect(lines.slice(28, 32).map((l) => l.trim())).toEqual([
      'let text = String::from("m3b-text");',
      'let slice: &str = &text[..3];',
      'let numbers = vec![6, 7];',
      'let maybe = Some(42);',
    ]);
    expect(lines.join('\n')).toContain('println!("{} {}", add(compute(), i32::from(found)), show());');
  });

  it('the Rust queue measures lldb-dap', () => {
    const steps = rawQueue('queue-rust.json').steps;
    expect(parseQueue(JSON.parse(fill(readFileSync(join(e2e, 'm3b', 'queue-rust.json'), 'utf8')))).steps.length).toBe(steps.length);
    const waits = steps.filter((s) => (s.argv ?? []).includes('{{file:wait-extensions.sh}}'));
    expect(waits.length).toBeGreaterThanOrEqual(2);
    for (const w of waits) {
      expect(w.argv).toContain('llvm-vs-code-extensions.lldb-dap');
      expect(w.argv).not.toContain('vadimcn.vscode-lldb');
    }
    expect(steps.find((s) => s.label === 'b9-bundle-installed')?.argv).toEqual(['sh', '-c', '{{file:wait-extensions.sh}}', 'sh', 'rust-lang.rust-analyzer', 'llvm-vs-code-extensions.lldb-dap']);
    // Review Focus 5: every debug step names lldb-dap, so a CodeLLDB left in the volume cannot pass for it.
    const debugs = steps.filter((s) => ['debugRun', 'debugValues', 'lensDebug'].includes(s.step));
    expect(debugs.length).toBe(5);
    for (const d of debugs) expect(d.debugType).toBe('lldb-dap');

    const firstStop = steps.findIndex((s) => s.step === 'stopEditing');
    const b6 = steps.findIndex((s) => s.label === 'b6-no-host-forwarding-first');
    expect(b6).toBeGreaterThan(0);
    expect(firstStop).toBe(b6 + 5);
    expect(steps.slice(b6 + 1, firstStop)).toEqual([
      { step: 'containerCheck', window: 'container', label: 'b9-first-session-lldb-dap', argv: ['sh', '-c', '{{file:wait-extensions.sh}}', 'sh', 'llvm-vs-code-extensions.lldb-dap'], expectExit: 0, timeoutMs: 1000000 },
      { step: 'runTask', window: 'container', label: 'm3b-build', timeoutMs: 1800000 },
      { ...RUN_STEP, window: 'container', debugType: 'lldb-dap', continueOnFail: true },
      // M8 Task 5: an editor left open is restored in the next session before /workspace is filled, and rust-analyzer
      // then starts without the workspace's testExplorer setting (VS Code). The second session measures tests as W9.2 did.
      { step: 'closeEditors', window: 'container' },
    ]);

    const run = steps.findIndex((s, i) => i > firstStop && s.step === 'debugRun');
    expect(steps[run]).toEqual({ ...RUN_STEP, window: 'container', debugType: 'lldb-dap' });
    expect(steps.slice(run + 1, run + 5)).toEqual([
      { ...VALUES_STEP, window: 'container' },
      { ...LENS_STEP, window: 'container' },
      { ...LENS_STEP, window: 'container', lensLine: 52, line: 53 },
      { step: 'debugInputs', window: 'container', config: 'm3b-rust', file: 'src/main.rs', line: 22, timeoutMs: 900000 },
    ]);

    const cppNoDownload = rawQueue('queue-cpp.json').steps.find((s) => s.label === 'c-no-download');
    const scan = steps.findIndex((s) => s.step === 'secretScan');
    expect(steps[scan - 1]).toEqual({ step: 'containerCheck', window: 'container', label: 'r-no-download', argv: cppNoDownload?.argv, expectExit: 0 });
  });

  it('the old-image queues', () => {
    const importQueue = rawQueue('queue-m8-old-image-import.json');
    const oldQueue = rawQueue('queue-m8-old-image.json');
    for (const name of ['queue-m8-old-image-import.json', 'queue-m8-old-image.json']) {
      const q = parseQueue(JSON.parse(fill(readFileSync(join(e2e, 'm3b', name), 'utf8'))));
      expect(q.steps.length).toBe(rawQueue(name).steps.length);
    }
    expect(importQueue.importSource).toBe('{{fixture:rust-old-image}}');
    expect(importQueue.steps.map((s) => s.step)).toEqual(['connect', 'command', 'waitFor', 'waitFor', 'stopEditing']);
    expect(importQueue.steps[1]).toMatchObject({ id: 'sbuild.importCode', account: 'dev1', answers: { devImage: 'rust' } });
    // The import runs after WS.start and not once the session is ending (`runImport`): ending at wsEngineRunning could
    // leave the clone without `schrodinger.yml`, and the next profile would open the default image (Grok review).
    expect(importQueue.steps[3]).toMatchObject({ condition: { kind: 'messageShown', id: 'importDone' } });

    expect(oldQueue.importSource).toBeUndefined();
    expect(oldQueue.steps.some((s) => s.id === 'sbuild.importCode')).toBe(false);
    expect(oldQueue.steps.map((s) => s.step)).toEqual([
      'connect',
      'startEditing',
      'waitFor',
      'wait',
      'writeFile',
      'stopEditing',
      'startEditing',
      'waitFor',
      'wait',
      'stopEditing',
    ]);
    const write = oldQueue.steps.findIndex((s) => s.step === 'writeFile');
    expect(oldQueue.steps[write]).toMatchObject({ path: 'schrodinger.yml', content: 'devImage: rust\n' });
    expect(write).toBeLessThan(oldQueue.steps.findIndex((s) => s.step === 'stopEditing'));

    const old = join(e2e, 'fixtures', 'm3b', 'rust-old-image');
    expect(readFileSync(join(old, 'schrodinger.yml'), 'utf8')).toBe('devImage: sbuild-e2e-oldrust:m8\n');
    expect(readFileSync(join(old, 'src', 'main.rs'), 'utf8')).toBe('fn main() {}\n');
    const cargo = readFileSync(join(old, 'Cargo.toml'), 'utf8');
    for (const line of ['name = "m8-old-image"', 'version = "0.1.0"', 'edition = "2021"']) expect(cargo).toContain(line);
  });
});

// M9 Task 10: the history measurement steps (design 7.2, plan Task 10).
describe('M9 harness steps (Task 10)', () => {
  const one = (step: Record<string, unknown>) => parseQueue({ runId: 'x', steps: [step] }).steps[0];
  const bad = (step: Record<string, unknown>) => at(() => parseQueue({ runId: 'x', steps: [step] }));
  const SHA = 'ab'.repeat(32);
  const OTHER = 'cd'.repeat(32);

  it('parses the five new steps and the two plant steps', () => {
    expect(one({ step: 'history', command: 'sbuild.history.file', path: 'src/main.txt', expect: { view: 'file', commits: 3 }, timeoutMs: 1000, window: 'container' })).toEqual({
      step: 'history',
      command: 'sbuild.history.file',
      path: 'src/main.txt',
      expect: { view: 'file', commits: 3 },
      timeoutMs: 1000,
      window: 'container',
    });
    expect(one({ step: 'history', command: 'sbuild.history.show', args: ['HEAD'], expect: { more: false }, timeoutMs: 1000 })).toMatchObject({ args: ['HEAD'] });
    expect(
      one({ step: 'history', command: 'sbuild.history.compare', args: [{ a: 'main', b: 'side', mode: 'since-base' }], expect: { bases: 'one', files: 1 }, timeoutMs: 1000 }),
    ).toMatchObject({ args: [{ a: 'main', b: 'side', mode: 'since-base' }], expect: { bases: 'one', files: 1 } });
    expect(one({ step: 'history', expect: { blame: { uncommitted: 1, runs: [[2, 0], [1, -1], [3, -2]] } }, timeoutMs: 1000 })).toEqual({
      step: 'history',
      expect: { blame: { uncommitted: 1, runs: [[2, 0], [1, -1], [3, -2]] } },
      timeoutMs: 1000,
    });
    expect(one({ step: 'historyOpen', command: 'openChange', commit: 2, file: 0, expectSha256: [SHA, OTHER], timeoutMs: 1000 })).toEqual({
      step: 'historyOpen',
      command: 'openChange',
      commit: 2,
      file: 0,
      expectSha256: [SHA, OTHER],
      timeoutMs: 1000,
    });
    expect(one({ step: 'historyOpen', command: 'compareWorkspace', commit: 0, path: 'dir with space/a#b?.txt', expectSha256: [SHA, OTHER], timeoutMs: 1000 })).toMatchObject({
      path: 'dir with space/a#b?.txt',
    });
    expect(one({ step: 'historyOpen', command: 'openVersion', commit: 1, file: 3, side: 'old', expectSha256: [SHA], timeoutMs: 1000 })).toMatchObject({ side: 'old' });
    expect(one({ step: 'historyOpenCommit', commit: 5, expectDiffs: 100, timeoutMs: 1000 })).toEqual({ step: 'historyOpenCommit', commit: 5, expectDiffs: 100, timeoutMs: 1000 });
    for (const channel of ['subject', 'email', 'ref']) expect(one({ step: 'historyCanary', channel })).toEqual({ step: 'historyCanary', channel });
    expect(one({ step: 'historyEndWatch', reopenSha256: SHA, timeoutMs: 1000 })).toEqual({ step: 'historyEndWatch', reopenSha256: SHA, timeoutMs: 1000 });
    expect(one({ step: 'historyEndWatch', reopenSha256: SHA, expectOpen: 4, timeoutMs: 1000 })).toMatchObject({ expectOpen: 4 });
    expect(one({ step: 'historyOpen', command: 'openChange', commit: 0, file: 1, expectSha256: [SHA, OTHER], keepOpen: true, timeoutMs: 1000 })).toMatchObject({ keepOpen: true });
    expect(one({ step: 'plantHistory' })).toEqual({ step: 'plantHistory' });
    expect(one({ step: 'unplantHistory' })).toEqual({ step: 'unplantHistory' });
  });

  it('history calls only the sbuild.history commands a user calls, and more', () => {
    for (const command of ['sbuild.git.open', 'sbuild.history.openCommit', 'sbuild.history.blameShowCommit', 'workbench.action.closeAllEditors', 'sbuild.ws.historySummary']) {
      expect(bad({ step: 'history', command, expect: { commits: 1 }, timeoutMs: 1000 })).toBe('steps.0.command');
    }
    expect(one({ step: 'history', command: 'sbuild.history.more', expect: { commits: 51 }, timeoutMs: 1000 })).toMatchObject({ command: 'sbuild.history.more' });
  });

  it('file and blame take a path; show and compare take their one argument, so no QuickPick waits', () => {
    expect(bad({ step: 'history', command: 'sbuild.history.file', expect: { commits: 1 }, timeoutMs: 1000 })).toBe('steps.0.path');
    expect(bad({ step: 'history', command: 'sbuild.history.show', path: 'a.txt', args: ['HEAD'], expect: { commits: 1 }, timeoutMs: 1000 })).toBe('steps.0.path');
    expect(bad({ step: 'history', path: 'a.txt', expect: { commits: 1 }, timeoutMs: 1000 })).toBe('steps.0.path');
    expect(bad({ step: 'history', command: 'sbuild.history.show', expect: { commits: 1 }, timeoutMs: 1000 })).toBe('steps.0.args');
    expect(bad({ step: 'history', command: 'sbuild.history.compare', expect: { commits: 1 }, timeoutMs: 1000 })).toBe('steps.0.args');
    expect(bad({ step: 'history', command: 'sbuild.history.file', path: 'a.txt', args: ['HEAD'], expect: { commits: 1 }, timeoutMs: 1000 })).toBe('steps.0.args');
    expect(bad({ step: 'history', command: 'sbuild.history.show', args: ['a..b'], expect: { commits: 1 }, timeoutMs: 1000 })).toBe('steps.0.args');
    expect(bad({ step: 'history', command: 'sbuild.history.show', args: ['HEAD', 'main'], expect: { commits: 1 }, timeoutMs: 1000 })).toBe('steps.0.args');
    const compare = (arg: unknown) => bad({ step: 'history', command: 'sbuild.history.compare', args: [arg], expect: { files: 1 }, timeoutMs: 1000 });
    expect(compare({ a: 'main', b: 'side', mode: 'merge' })).toBe('steps.0.args.0.mode');
    expect(compare({ a: 'main', b: 'side', mode: 'tips', extra: 1 })).toBe('steps.0.args.0.extra');
    expect(compare({ a: '-x', b: 'side', mode: 'tips' })).toBe('steps.0.args.0.a');
    expect(compare('main')).toBe('steps.0.args');
  });

  it('a history expect names only summary fields, with their types', () => {
    const expectAt = (expect: unknown) => bad({ step: 'history', command: 'sbuild.history.more', expect, timeoutMs: 1000 });
    expect(expectAt({})).toBe('steps.0.expect');
    expect(expectAt({ title: 'x' })).toBe('steps.0.expect.title');
    expect(expectAt({ view: 'graph' })).toBe('steps.0.expect.view');
    expect(expectAt({ commits: -1 })).toBe('steps.0.expect.commits');
    expect(expectAt({ more: 'no' })).toBe('steps.0.expect.more');
    expect(expectAt({ bases: 'two' })).toBe('steps.0.expect.bases');
    expect(expectAt({ blame: {} })).toBe('steps.0.expect.blame');
    expect(expectAt({ blame: { boundaryReason: 'gone' } })).toBe('steps.0.expect.blame.boundaryReason');
    expect(expectAt({ blame: { runs: [[0, 1]] } })).toBe('steps.0.expect.blame.runs');
    expect(expectAt({ blame: { runs: [[1, -3]] } })).toBe('steps.0.expect.blame.runs');
    expect(expectAt({ blame: { runs: [[1, 0, 2]] } })).toBe('steps.0.expect.blame.runs');
    expect(expectAt({ blame: { waitingKeys: 1 } })).toBe('steps.0.expect.blame.waitingKeys');
  });

  it('historyOpen takes one of file or path, and as many hashes as the tab has sides', () => {
    const base = { step: 'historyOpen', command: 'openChange', commit: 0, expectSha256: [SHA, OTHER], timeoutMs: 1000 };
    expect(bad({ ...base })).toBe('steps.0.file');
    expect(bad({ ...base, file: 0, path: 'a.txt' })).toBe('steps.0.file');
    expect(bad({ ...base, path: '../a.txt' })).toBe('steps.0.path');
    expect(bad({ ...base, file: 0, side: 'old' })).toBe('steps.0.side');
    expect(bad({ ...base, file: 0, expectSha256: [SHA] })).toBe('steps.0.expectSha256');
    expect(bad({ ...base, file: 0, expectSha256: [SHA, 'x'] })).toBe('steps.0.expectSha256');
    expect(bad({ ...base, command: 'openVersion', file: 0 })).toBe('steps.0.expectSha256');
    expect(bad({ ...base, command: 'openCommit', file: 0 })).toBe('steps.0.command');
    expect(bad({ step: 'historyOpenCommit', commit: 0, expectDiffs: 101, timeoutMs: 1000 })).toBe('steps.0.expectDiffs');
    expect(bad({ ...base, file: 0, keepOpen: false })).toBe('steps.0.keepOpen');
    expect(bad({ step: 'historyEndWatch', reopenSha256: SHA, expectOpen: 0, timeoutMs: 1000 })).toBe('steps.0.expectOpen');
  });

  it('historyCanary has the three git channels only; historyEndWatch needs a SHA-256', () => {
    for (const channel of ['head', 'name', 'body', 'tag']) expect(bad({ step: 'historyCanary', channel })).toBe('steps.0.channel');
    expect(bad({ step: 'historyCanary', channel: 'ref', value: 'x' })).toBe('steps.0.value');
    expect(bad({ step: 'historyEndWatch', reopenSha256: 'x', timeoutMs: 1000 })).toBe('steps.0.reopenSha256');
  });

  it('secretScan takes the M9 canaries', () => {
    const q = parseQueue({ runId: 'x', m4Seed: SHA, steps: [{ step: 'secretScan', values: ['m9CanarySubject', 'm9CanaryEmail', 'm9CanaryRef'], targets: [{ kind: 'profile', label: 'logs', dir: 'logs' }] }] });
    expect(q.steps[0]).toMatchObject({ values: ['m9CanarySubject', 'm9CanaryEmail', 'm9CanaryRef'] });
  });

  it('the M9 canaries are per channel and differ from the M4 ones of the same seed', () => {
    const seed = '12'.repeat(32);
    const values = HISTORY_CANARY_CHANNELS.map((c) => m9DerivedCanary(seed, c));
    expect(new Set(values).size).toBe(3);
    for (const v of values) expect(v).toMatch(/^[0-9a-f]{64}$/);
    expect(m9DerivedCanary(seed, 'subject')).toBe(createHash('sha256').update(`${seed}:subject`).digest('hex'));
    expect(values).not.toContain(m4DerivedCanary(seed, 'head'));
  });

  it('a summary is read only in the protocol shape, and an expect matches the fields it names', () => {
    const summary = { view: 'file', commits: 3, files: 1, renamed: 1, unreadable: 0, more: false, truncated: false, blame: { lines: 3, uncommitted: 1, boundary: 0, waitingKeys: false, runs: [[2, 0], [1, -1]] } };
    const read = readHistorySummary(summary);
    expect(read).toEqual(summary);
    expect(readHistorySummary({ ...summary, commits: '3' })).toBeUndefined();
    // The rename pair count (M10) is a count, and a summary without it is from another version.
    const { renamed: _renamed, ...withoutRenamed } = summary;
    expect(readHistorySummary(withoutRenamed)).toBeUndefined();
    expect(readHistorySummary({ ...summary, renamed: '1' })).toBeUndefined();
    expect(readHistorySummary({ ...summary, renamed: -1 })).toBeUndefined();
    expect(readHistorySummary({ ...summary, renamed: 1.5 })).toBeUndefined();
    expect(readHistorySummary({ ...summary, view: 'graph' })).toBeUndefined();
    expect(readHistorySummary({ ...summary, bases: 'two' })).toBeUndefined();
    expect(readHistorySummary({ ...summary, blame: { ...summary.blame, runs: [[1, 'a']] } })).toBeUndefined();
    expect(readHistorySummary({ ...summary, blame: { ...summary.blame, boundaryReason: 'gone' } })).toBeUndefined();
    expect(readHistorySummary(undefined)).toBeUndefined();
    const s = read as NonNullable<typeof read>;
    expect(historyMatches(s, { view: 'file', commits: 3 })).toBe(true);
    expect(historyMatches(s, { commits: 4 })).toBe(false);
    expect(historyMatches(s, { blame: { uncommitted: 1, runs: [[2, 0], [1, -1]] } })).toBe(true);
    // `runs` is the whole list: a prefix is not a match.
    expect(historyMatches(s, { blame: { runs: [[2, 0]] } })).toBe(false);
    expect(historyMatches(s, { blame: { runs: [[2, 0], [1, -2]] } })).toBe(false);
    expect(historyMatches({ ...s, blame: undefined }, { blame: { lines: 3 } })).toBe(false);
    expect(historyMatches(s, { bases: 'one' })).toBe(false);
  });

  it('the H8 plant has each S1 setting, as shell commands that leave a marker, and refuses a quote in its paths', () => {
    const p = historyPlant('C:\\work\\m4-marker', 'C:\\work\\m9-gpg.sh');
    const keys = p.config.map(([k]) => k);
    expect(keys).toEqual([
      'gpg.program',
      'log.showSignature',
      'diff.external',
      'diff.mk.textconv',
      'diff.mk.command',
      'core.pager',
      'pager.rev-list',
      'pager.diff-tree',
      'pager.for-each-ref',
      'pager.cat-file',
      'pager.merge-base',
      'color.ui',
    ]);
    expect(Object.fromEntries(p.config)['gpg.program']).toBe('C:/work/m9-gpg.sh');
    expect(Object.fromEntries(p.config)['diff.external']).toContain("'C:/work/m4-marker/external-'$$");
    expect(p.hook.startsWith(`#!/bin/sh\n${HISTORY_PLANT_SIGNATURE}\n`)).toBe(true);
    expect(p.gpgScript).toContain('exit 1');
    expect(p.attributes).toBe('* diff=mk\n');
    expect(() => historyPlant("C:\\it's", 'C:\\g.sh')).toThrow();
    expect(() => historyPlant('C:\\m', 'C:\\"g.sh')).toThrow();
  });
});

// M10 Task 6: the rename pairing measurement steps (design 7.2).
describe('M10 harness steps (Task 6)', () => {
  const one = (step: Record<string, unknown>) => parseQueue({ runId: 'x', steps: [step] }).steps[0];
  const bad = (step: Record<string, unknown>) => at(() => parseQueue({ runId: 'x', steps: [step] }));
  const SHA = 'ab'.repeat(32);
  const OTHER = 'cd'.repeat(32);
  const counts = { seq: 1, available: true, conflicts: 0, changes: 1, untracked: 0, renamed: 1, unreadable: 0, quickDiffServed: 0, pairNotices: 1, staged: 0 };

  it('gitSummary expects renamed and pairNotices; history expects renamed', () => {
    expect(one({ step: 'gitSummary', expect: { changes: 1, untracked: 0, renamed: 1, pairNotices: 0 }, timeoutMs: 1000 })).toEqual({
      step: 'gitSummary',
      expect: { changes: 1, untracked: 0, renamed: 1, pairNotices: 0 },
      timeoutMs: 1000,
    });
    expect(one({ step: 'gitSummary', expect: { renamed: 1 }, timeoutMs: 1000, holdMs: 8000 })).toEqual({ step: 'gitSummary', expect: { renamed: 1 }, timeoutMs: 1000, holdMs: 8000 });
    expect(bad({ step: 'gitSummary', expect: { renamed: 1 }, timeoutMs: 1000, holdMs: 10 })).toBe('steps.0.holdMs');
    expect(one({ step: 'gitSummary', expect: { renamed: 1 }, timeoutMs: 1000, holdMs: 8000, newer: true })).toMatchObject({ holdMs: 8000, newer: true });
    // `newer` lengthens a hold: alone it would be ignored.
    expect(bad({ step: 'gitSummary', expect: { renamed: 1 }, timeoutMs: 1000, newer: true })).toBe('steps.0.newer');
    expect(bad({ step: 'gitSummary', expect: { renamed: 1 }, timeoutMs: 1000, holdMs: 8000, newer: false })).toBe('steps.0.newer');
    expect(bad({ step: 'gitSummary', expect: { renamed: -1 }, timeoutMs: 1000 })).toBe('steps.0.expect.renamed');
    expect(bad({ step: 'gitSummary', expect: { pairNotices: 1.5 }, timeoutMs: 1000 })).toBe('steps.0.expect.pairNotices');
    expect(one({ step: 'history', expect: { view: 'compare', files: 1, renamed: 1 }, timeoutMs: 1000 })).toEqual({
      step: 'history',
      expect: { view: 'compare', files: 1, renamed: 1 },
      timeoutMs: 1000,
    });
    expect(bad({ step: 'history', expect: { renamed: '1' }, timeoutMs: 1000 })).toBe('steps.0.expect.renamed');
  });

  it('a hold watches every readable answer from at once, and needs one readable answer', () => {
    expect(HOLD_POLL_MS).toBe(250);
    const s = (seq: number, renamed: number) => readGitSummary({ ...counts, seq, renamed })!;
    const want = { renamed: 1 };
    const o = { holdMs: 8000, newer: false, totalMs: 0, timeoutMs: 180_000 };
    // The match that starts the hold is not one of its readable answers.
    let state = holdStart(s(5, 1), 5);
    expect(holdVerdict(state, { ...o, elapsedMs: 8000 })).toBe('unread');
    expect(holdVerdict(state, { ...o, elapsedMs: 100 })).toBe('holding');
    // An answer that cannot be read counts for nothing; a readable one must match.
    state = holdPoll(state, undefined, want, 5);
    expect(state.readable).toBe(0);
    state = holdPoll(state, s(5, 1), want, 5);
    expect(holdVerdict(state, { ...o, elapsedMs: 8000 })).toBe('held');
    const dropped = holdPoll(state, s(6, 0), want, 5);
    expect(holdVerdict(dropped, { ...o, elapsedMs: 100 })).toBe('broken');
    // The answer that broke the hold is kept for the log, also after a later one matches again.
    expect(holdPoll(dropped, s(7, 1), want, 5).broken).toEqual(s(6, 0));
    expect(dropped.last).toEqual(s(6, 0));
  });

  it('a newer hold lasts until an answer of a status after the last one an earlier step read', () => {
    const s = (seq: number) => readGitSummary({ ...counts, seq })!;
    const want = { renamed: 1 };
    const o = { holdMs: 8000, newer: true, totalMs: 9000, timeoutMs: 180_000 };
    // The match is of the status before the write (5): the hold goes on past holdMs.
    let state = holdPoll(holdStart(s(5), 5), s(5), want, 5);
    expect(holdVerdict(state, { ...o, elapsedMs: 8000 })).toBe('holding');
    expect(holdVerdict(state, { ...o, elapsedMs: 9000, totalMs: 180_000 })).toBe('stale');
    state = holdPoll(state, s(6), want, 5);
    expect(state.newer).toBe(true);
    expect(holdVerdict(state, { ...o, elapsedMs: 8000 })).toBe('held');
    // Not before holdMs, even with the newer status in.
    expect(holdVerdict(state, { ...o, elapsedMs: 7999 })).toBe('holding');
    // A match already of a newer status counts; with no status read before, any status does.
    expect(holdStart(s(6), 5).newer).toBe(true);
    expect(holdStart(s(1), undefined).newer).toBe(true);
    // An answer without a sequence is not newer.
    expect(holdStart(readGitSummary({ ...counts, seq: undefined })!, 5).newer).toBe(false);
  });

  it('a gitSummary answer needs renamed and pairNotices as counts, and both match exactly', () => {
    const s = readGitSummary(counts);
    expect(s).toEqual({ seq: 1, available: true, conflicts: 0, changes: 1, untracked: 0, renamed: 1, unreadable: 0, quickDiffServed: 0, pairNotices: 1, staged: 0 });
    for (const field of ['renamed', 'pairNotices']) {
      expect(readGitSummary({ ...counts, [field]: undefined }), field).toBeUndefined();
      expect(readGitSummary({ ...counts, [field]: -1 }), field).toBeUndefined();
      expect(readGitSummary({ ...counts, [field]: '1' }), field).toBeUndefined();
    }
    expect(summaryMatches(s!, { renamed: 1, pairNotices: 1 })).toBe(true);
    expect(summaryMatches(s!, { renamed: 0 })).toBe(false);
    // Not a lower bound like quickDiffServed: a second notice for the same reason is a failure.
    expect(summaryMatches(s!, { pairNotices: 0 })).toBe(false);
    expect(summaryMatches(readGitSummary({ ...counts, pairNotices: 2 })!, { pairNotices: 1 })).toBe(false);
  });

  it('historyMatches compares renamed', () => {
    const s = readHistorySummary({ view: 'compare', commits: 0, files: 1, renamed: 1, unreadable: 0, more: false, truncated: false })!;
    expect(historyMatches(s, { files: 1, renamed: 1 })).toBe(true);
    expect(historyMatches(s, { renamed: 0 })).toBe(false);
  });

  it('gitOpen takes the left document path; historyOpen the old path of a comparison', () => {
    expect(one({ step: 'gitOpen', path: 'docs/manual.md', side: 'head', docPath: 'docs/guide.md', sha256: SHA, timeoutMs: 1000 })).toEqual({
      step: 'gitOpen',
      path: 'docs/manual.md',
      side: 'head',
      docPath: 'docs/guide.md',
      sha256: SHA,
      timeoutMs: 1000,
    });
    expect(bad({ step: 'gitOpen', path: 'a.txt', side: 'head', docPath: '../a.txt', timeoutMs: 1000 })).toBe('steps.0.docPath');
    expect(bad({ step: 'gitOpen', path: 'a.txt', side: 'head', docPath: '/a.txt', timeoutMs: 1000 })).toBe('steps.0.docPath');
    // R6 (a)'s samples: one past the read cap opens as the workspace file. Only a pair sample (HEAD side, `docPath`).
    expect(one({ step: 'gitOpen', path: 'r6a2/f-001.txt', side: 'head', docPath: 'r6a/f-001.txt', sha256: SHA, unpairedOk: true, timeoutMs: 1000 })).toMatchObject({ unpairedOk: true });
    expect(bad({ step: 'gitOpen', path: 'a.txt', side: 'head', sha256: SHA, unpairedOk: true, timeoutMs: 1000 })).toBe('steps.0.unpairedOk');
    expect(bad({ step: 'gitOpen', path: 'a.txt', side: 'ours', docPath: 'b.txt', unpairedOk: true, timeoutMs: 1000 })).toBe('steps.0.unpairedOk');
    expect(bad({ step: 'gitOpen', path: 'a.txt', side: 'head', docPath: 'b.txt', unpairedOk: 1, timeoutMs: 1000 })).toBe('steps.0.unpairedOk');
    expect(one({ step: 'historyOpen', command: 'openChange', commit: 0, path: 'lib/helpers.txt', oldPath: 'lib/util.txt', expectSha256: [SHA, OTHER], timeoutMs: 1000 })).toMatchObject({
      path: 'lib/helpers.txt',
      oldPath: 'lib/util.txt',
    });
    // One document: no left side to name.
    expect(bad({ step: 'historyOpen', command: 'openVersion', commit: 0, file: 0, side: 'old', oldPath: 'a.txt', expectSha256: [SHA], timeoutMs: 1000 })).toBe('steps.0.oldPath');
    // The workspace comparison's left side is the file's new version, never its old path (Bugbot on PR #251).
    expect(bad({ step: 'historyOpen', command: 'compareWorkspace', commit: 0, path: 'lib/helpers.txt', oldPath: 'lib/util.txt', expectSha256: [SHA, OTHER], timeoutMs: 1000 })).toBe('steps.0.oldPath');
    expect(bad({ step: 'historyOpen', command: 'openChange', commit: 0, file: 0, oldPath: 'a\\b.txt', expectSha256: [SHA, OTHER], timeoutMs: 1000 })).toBe('steps.0.oldPath');
    // R9's first open only loads the list: no hashes, and then no left side to check either.
    expect(one({ step: 'historyOpen', command: 'openChange', commit: 5, file: 0, timeoutMs: 1000 })).toEqual({ step: 'historyOpen', command: 'openChange', commit: 5, file: 0, timeoutMs: 1000 });
    expect(bad({ step: 'historyOpen', command: 'openChange', commit: 5, file: 0, oldPath: 'a.txt', timeoutMs: 1000 })).toBe('steps.0.expectSha256');
    expect(bad({ step: 'historyOpen', command: 'openChange', commit: 5, file: 0, expectSha256: [SHA], timeoutMs: 1000 })).toBe('steps.0.expectSha256');
  });

  it('gitQuickDiff needs the file, the original document path, its hash and a time limit', () => {
    const step = { step: 'gitQuickDiff', path: 'docs/manual.md', docPath: 'docs/guide.md', sha256: SHA, timeoutMs: 60000, window: 'container' };
    expect(one(step)).toEqual(step);
    for (const key of ['path', 'docPath', 'sha256', 'timeoutMs']) expect(bad({ ...step, [key]: undefined }), key).toBe(`steps.0.${key}`);
    expect(bad({ ...step, docPath: '../x' })).toBe('steps.0.docPath');
    expect(bad({ ...step, sha256: 'AB'.repeat(32) })).toBe('steps.0.sha256');
    expect(bad({ ...step, extra: 1 })).toBe('steps.0.extra');
  });

  it('writeFileBytes takes canonical base64 of at most 1 MiB', () => {
    const bytes = Buffer.from([0, 1, 2, 255, 0, 10]);
    expect(one({ step: 'writeFileBytes', path: 'assets/logo3.bin', base64: bytes.toString('base64') })).toEqual({
      step: 'writeFileBytes',
      path: 'assets/logo3.bin',
      base64: bytes.toString('base64'),
    });
    expect(one({ step: 'writeFileBytes', path: 'empty.bin', base64: '' })).toMatchObject({ base64: '' });
    expect(one({ step: 'writeFileBytes', path: 'max.bin', base64: Buffer.alloc(MAX_WRITE_BYTES).toString('base64') })).toMatchObject({ step: 'writeFileBytes' });
    expect(bad({ step: 'writeFileBytes', path: 'big.bin', base64: Buffer.alloc(MAX_WRITE_BYTES + 1).toString('base64') })).toBe('steps.0.base64');
    // Not canonical: missing padding, a character outside the alphabet, URL-safe letters, spaces.
    for (const base64 of ['AAE', 'AA=E', 'AA-_', 'AA E', 'AAE=\n', 'AAF=']) {
      expect(bad({ step: 'writeFileBytes', path: 'a.bin', base64 }), base64).toBe('steps.0.base64');
    }
    expect(bad({ step: 'writeFileBytes', path: '../a.bin', base64: 'AA==' })).toBe('steps.0.path');
  });
});

// M9 Task 10: the measurement queues (scripts/e2e/m9/queue-*.json), one per window in Task 11's H1–H12 order.
/**
 * Each step that reads the container comes after a session start, and a git or history read after a gitSummary of the
 * same session. The UI answers history commands not-ready until it has handed the container its first git state
 * (HistoryLoop), and a gitSummary matches only after that (`available`). M10 Cursor run 2026-12-16: a history step
 * right after a reopen lost that race and showed no view.
 */
function expectReadsAfterFirstState(queues: { f: string; q: Queue }[]): void {
  for (const { f, q } of queues) {
    let started = false;
    let stated = false;
    q.steps.forEach((s, i) => {
      if (s.step === 'waitFor' && s.condition.kind === 'wsEngineRunning') started = true;
      if (s.step === 'stopEditing') started = stated = false;
      if (['history', 'historyOpen', 'historyOpenCommit', 'gitSummary', 'gitOpen', 'gitQuickDiff'].includes(s.step)) expect(started, `${f} step ${i}`).toBe(true);
      if (['history', 'historyOpen', 'historyOpenCommit', 'gitOpen', 'gitQuickDiff'].includes(s.step)) expect(stated, `${f} step ${i} before a gitSummary`).toBe(true);
      if (s.step === 'gitSummary') stated = true;
    });
  }
}

describe('M9 queue templates', () => {
  const repo = join(__dirname, '..', '..', '..');
  const dir = join(repo, 'scripts', 'e2e', 'm9');
  const files = existsSync(dir) ? readdirSync(dir).filter((f) => /^queue-.*\.json$/.test(f)).sort() : [];
  const fill = (text: string) =>
    text
      .replace(/"\{\{num:[A-Za-z]+\}\}"/g, '0')
      .replace(/\{\{projectId\}\}/g, '00000000-0000-4000-8000-000000000000')
      .replace(/\{\{m4Seed\}\}/g, 'ab'.repeat(32))
      .replace(/\{\{(clone|repo|work|appData|localAppData|temp|m9Fixture)\}\}/g, '/m9/stand-in')
      .replace(/\{\{[A-Za-z]+(:[a-z]+)?\}\}/g, 'x');
  const parsed = () => files.map((f) => ({ f, q: parseQueue(JSON.parse(fill(readFileSync(join(dir, f), 'utf8')))) }));
  const sha = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex');

  it('a step that reads the container comes after a session start, and a git or history read after its first git state', () => {
    expectReadsAfterFirstState(parsed());
  });

  it('there is one template per window, in the window order of H1–H12', () => {
    expect(files).toEqual([
      'queue-01-a-h1-h5.json',
      'queue-02-a-h6-rekey.json',
      'queue-03-a-h6-destroyed-h7.json',
      'queue-04-a-h7-moved-h8.json',
      'queue-05-a-h9-canary.json',
      'queue-06-scan-h9-h10.json',
      'queue-07-a-h11-end.json',
      'queue-08-wt-h12.json',
    ]);
  });
  for (const f of files) {
    it(`${f} parses`, () => {
      expect(parseQueue(JSON.parse(fill(readFileSync(join(dir, f), 'utf8')))).steps.length).toBeGreaterThan(0);
    });
  }
  it("every reopenSha256 is the SHA-256 of the workspace extension's REOPEN_TEXT", () => {
    const rules = readFileSync(join(repo, 'packages', 'ext-workspace', 'src', 'git-scm-rules.ts'), 'utf8');
    const text = /export const REOPEN_TEXT = '([^']*)';/.exec(rules)?.[1];
    expect(text).toBeDefined();
    const watches = parsed().flatMap(({ q }) => q.steps.filter((s) => s.step === 'historyEndWatch'));
    expect(watches.length).toBeGreaterThan(0);
    for (const w of watches) expect(w.step === 'historyEndWatch' && w.reopenSha256).toBe(sha(text as string));
  });
  it('every queue that writes or scans a canary carries the seed', () => {
    for (const { f, q } of parsed()) {
      const usesSeed = q.steps.some((s) => s.step === 'writeCanaryLine' || s.step === 'historyCanary' || (s.step === 'secretScan' && s.values.some((v) => v.startsWith('m4') || v.startsWith('m9'))));
      expect(usesSeed && q.m4Seed === undefined, f).toBe(false);
    }
  });
  it('the H5 inserted text is the fixture src/main-inserted.txt, and the import has 100 files', () => {
    const fixture = join(repo, 'scripts', 'e2e', 'fixtures', 'm9');
    const inserted = readFileSync(join(fixture, 'src', 'main-inserted.txt'), 'utf8');
    const q1 = parsed()[0].q;
    expect(q1.steps.some((s) => s.step === 'editUnsaved' && s.path === 'src/main.txt' && s.content === inserted)).toBe(true);
    const count = (d: string): number => readdirSync(d, { withFileTypes: true }).reduce((n, e) => n + (e.isDirectory() ? count(join(d, e.name)) : 1), 0);
    // The special name (`?`) cannot be a Windows file: the queue writes it before the import commit.
    const written = q1.steps.filter((s) => s.step === 'writeFile').findIndex((s) => s.step === 'writeFile' && s.path === 'dir with space/a#b?.txt');
    expect(written).toBe(0);
    expect(count(fixture) + 1).toBe(100);
  });
  it('show and compare name refs in full (plan Task 9), or HEAD', () => {
    for (const { f, q } of parsed()) {
      for (const s of q.steps) {
        if (s.step !== 'history' || s.args === undefined) continue;
        const names = s.command === 'sbuild.history.show' ? (s.args as string[]) : [(s.args[0] as { a: string }).a, (s.args[0] as { b: string }).b];
        for (const name of names) expect(name === 'HEAD' || name.startsWith('refs/heads/'), `${f} ${name}`).toBe(true);
      }
    }
  });
  it('H11 expects its four history documents open', () => {
    const watch = parsed().flatMap(({ q }) => q.steps).find((s) => s.step === 'historyEndWatch');
    expect(watch?.step === 'historyEndWatch' && watch.expectOpen).toBe(4);
  });
  it('every plantHistory is undone in the same window, before the session ends', () => {
    for (const { f, q } of parsed()) {
      let planted = false;
      for (const s of q.steps) {
        if (s.step === 'plantHistory') planted = true;
        if (s.step === 'unplantHistory') planted = false;
        if (s.step === 'stopEditing') expect(planted, f).toBe(false);
      }
      expect(planted, f).toBe(false);
    }
  });
  it('a history step that names a file comes after the import or a session start (the workspace has it)', () => {
    for (const { f, q } of parsed()) {
      let started = false;
      q.steps.forEach((s, i) => {
        if (s.step === 'waitFor' && s.condition.kind === 'wsEngineRunning') started = true;
        if (s.step === 'stopEditing') started = false;
        if (s.step === 'history' || s.step === 'historyOpen' || s.step === 'historyOpenCommit') expect(started, `${f} step ${i}`).toBe(true);
      });
    }
  });
});

// M10 Task 6: the rename pairing queues (scripts/e2e/m10/queue-*.json), one per window in Task 7's R1–R12 order.
describe('M10 queue templates', () => {
  const repo = join(__dirname, '..', '..', '..');
  const dir = join(repo, 'scripts', 'e2e', 'm10');
  const fixture = join(repo, 'scripts', 'e2e', 'fixtures', 'm10');
  const files = existsSync(dir) ? readdirSync(dir).filter((f) => /^queue-.*\.json$/.test(f)).sort() : [];
  const fill = (text: string) =>
    text
      .replace(/"\{\{num:[A-Za-z]+\}\}"/g, '0')
      .replace(/\{\{projectId\}\}/g, '00000000-0000-4000-8000-000000000000')
      .replace(/\{\{m4Seed\}\}/g, 'ab'.repeat(32))
      .replace(/\{\{(clone|repo|work|appData|localAppData|temp|m10Fixture)\}\}/g, '/m10/stand-in')
      .replace(/\{\{[A-Za-z]+(:[a-z]+)?\}\}/g, 'x');
  const parsed = () => files.map((f) => ({ f, q: parseQueue(JSON.parse(fill(readFileSync(join(dir, f), 'utf8')))) }));
  const sha = (data: Buffer | string) => createHash('sha256').update(data).digest('hex');
  const fixtureFiles = (): Array<[string, Buffer]> => {
    const out: Array<[string, Buffer]> = [];
    const walk = (rel: string): void => {
      for (const e of readdirSync(join(fixture, rel), { withFileTypes: true })) {
        const child = rel === '' ? e.name : `${rel}/${e.name}`;
        if (e.isDirectory()) walk(child);
        else out.push([child, readFileSync(join(fixture, child))]);
      }
    };
    walk('');
    return out;
  };
  /** A numeric constant of the product, read from its source (the harness does not bundle the workspace extension). */
  const constant = (file: string, name: string): number => {
    const m = new RegExp(`export const ${name} = ([\\d_]+);`).exec(readFileSync(join(repo, file), 'utf8'));
    expect(m, name).not.toBeNull();
    return Number((m as RegExpExecArray)[1].replaceAll('_', ''));
  };

  it('there is one template per window, in the window order of R1–R12', () => {
    expect(files).toEqual([
      'queue-01-a-r1-r5-r8.json',
      'queue-02-a-r6-r10.json',
      'queue-03-a-r7-r9.json',
      'queue-04-a-r11-canary.json',
      'queue-05-scan-r11.json',
      'queue-06-wt-r12.json',
    ]);
  });
  for (const f of files) {
    it(`${f} parses`, () => {
      expect(parseQueue(JSON.parse(fill(readFileSync(join(dir, f), 'utf8')))).steps.length).toBeGreaterThan(0);
    });
  }
  it('the import expects every fixture file as untracked', () => {
    const first = parsed()[0].q.steps.find((s) => s.step === 'gitSummary');
    expect(first?.step === 'gitSummary' && first.expect.untracked).toBe(fixtureFiles().length);
  });
  it('every expected hash is the text the fixture or the queue last put at that path', () => {
    // Content by path as the queues leave the workspace, in window order; `last` keeps a path's text after it goes.
    const now = new Map<string, string | undefined>();
    const last = new Map<string, string | undefined>();
    const put = (p: string, h: string | undefined) => {
      now.set(p, h);
      last.set(p, h);
    };
    for (const [p, data] of fixtureFiles()) put(p, sha(data));
    const under = (p: string, d: string) => p === d || p.startsWith(`${d}/`);
    let checked = 0;
    for (const { f, q } of parsed()) {
      for (const [i, s] of q.steps.entries()) {
        const where = `${f} step ${i}`;
        if (s.step === 'writeFile') put(s.path, sha(s.content));
        else if (s.step === 'writeFileBytes') put(s.path, sha(Buffer.from(s.base64, 'base64')));
        else if (s.step === 'writeCanaryLine' && s.channel !== 'name') put(s.path, undefined);
        else if (s.step === 'renameFile') {
          for (const [p, h] of [...now]) {
            if (!under(p, s.from)) continue;
            now.delete(p);
            put(s.to + p.slice(s.from.length), h);
          }
        } else if (s.step === 'deleteFile') {
          for (const p of [...now.keys()]) if (under(p, s.path)) now.delete(p);
        } else if (s.step === 'gitOpen' && s.sha256 !== undefined) {
          expect(s.sha256, where).toBe(last.get(s.docPath ?? s.path));
          checked++;
        } else if (s.step === 'gitQuickDiff') {
          expect(s.sha256, where).toBe(last.get(s.docPath));
          checked++;
        } else if (s.step === 'historyOpen' && s.path !== undefined) {
          // Without an old path the file is new in that commit: its left side is empty.
          expect(s.expectSha256, where).toEqual([s.oldPath === undefined ? sha('') : last.get(s.oldPath), last.get(s.path)]);
          checked++;
        }
      }
    }
    expect(checked).toBeGreaterThan(15);
  });
  it('R6 (a) deletes more files than the read cap, each content once, and expects the cap in pairs', () => {
    const cap = constant('packages/ext-workspace/src/change-pairs.ts', 'MAX_PAIR_DELETED');
    const r6a = fixtureFiles().filter(([p]) => p.startsWith('r6a/'));
    expect(r6a.length).toBeGreaterThan(cap);
    expect(new Set(r6a.map(([, data]) => sha(data))).size).toBe(r6a.length);
    const steps = parsed()[1].q.steps;
    expect(steps.some((s) => s.step === 'gitSummary' && s.expect.changes === r6a.length && s.expect.renamed === cap && s.expect.untracked === r6a.length - cap)).toBe(true);
  });
  it('R6 (b) leaves more pairs than stage 3 takes once the same-name pair is out', () => {
    const maxAll = constant('packages/sync/src/rename-pairs.ts', 'MAX_ALL_PAIRS');
    const olds = fixtureFiles().filter(([p]) => /^r6b\/n\d+\.txt$/.test(p));
    const news = parsed()[1].q.steps.filter((s) => s.step === 'writeFile' && /^r6c\/m\d+\.txt$/.test(s.path));
    expect(olds.length).toBe(news.length);
    expect(olds.length * news.length).toBeGreaterThan(maxAll);
    const sameNamed = fixtureFiles().filter(([p]) => p.endsWith('/same.txt'));
    expect(sameNamed.map(([p]) => p)).toEqual(['r6b/a/same.txt']);
  });
  it('show and compare name refs in full, or HEAD', () => {
    for (const { f, q } of parsed()) {
      for (const s of q.steps) {
        if (s.step !== 'history' || s.args === undefined) continue;
        const names = s.command === 'sbuild.history.show' ? (s.args as string[]) : [(s.args[0] as { a: string }).a, (s.args[0] as { b: string }).b];
        for (const name of names) expect(name === 'HEAD' || name.startsWith('refs/heads/'), `${f} ${name}`).toBe(true);
      }
    }
  });
  it('every queue that writes or scans a canary carries the seed', () => {
    for (const { f, q } of parsed()) {
      const usesSeed = q.steps.some((s) => s.step === 'writeCanaryLine' || (s.step === 'secretScan' && s.values.some((v) => v.startsWith('m4'))));
      expect(usesSeed && q.m4Seed === undefined, f).toBe(false);
    }
  });
  it("R10 watches its pair's two documents for the workspace extension's REOPEN_TEXT", () => {
    const rules = readFileSync(join(repo, 'packages', 'ext-workspace', 'src', 'git-scm-rules.ts'), 'utf8');
    const text = /export const REOPEN_TEXT = '([^']*)';/.exec(rules)?.[1];
    expect(text).toBeDefined();
    const watches = parsed().flatMap(({ q }) => q.steps.filter((s) => s.step === 'historyEndWatch'));
    expect(watches).toHaveLength(1);
    expect(watches[0]).toMatchObject({ reopenSha256: sha(text as string), expectOpen: 2 });
  });
  it('a step that reads the container comes after a session start, and a git or history read after its first git state', () => {
    expectReadsAfterFirstState(parsed());
  });

  it('no M10 step leans on continueOnFail, which still fails the launch (m3b exit 3)', () => {
    const q = Object.fromEntries(parsed().map(({ f, q }) => [f, q.steps]));
    for (const [f, steps] of Object.entries(q)) for (const [i, st] of steps.entries()) expect((st as { continueOnFail?: true }).continueOnFail, `${f} ${i}`).toBeUndefined();
    // R6 (a)'s samples may open as plain files (past the read cap); their diffs must still match.
    const samples = q['queue-02-a-r6-r10.json'].filter((st) => st.step === 'gitOpen' && st.path.startsWith('r6a2/'));
    expect(samples).toHaveLength(3);
    for (const st of samples) expect(st).toMatchObject({ unpairedOk: true, sha256: expect.any(String) });
    // R7: the staged move is a delete and an add (no renames in the host status), held unpaired; M11 shows it staged.
    const r7 = q['queue-03-a-r7-r9.json'].find((st) => st.step === 'gitSummary' && st.holdMs !== undefined);
    expect(r7).toMatchObject({ expect: { staged: 2, changes: 0, untracked: 0, renamed: 0, unreadable: 0 }, holdMs: 10_000 });
    // R2: each 60 % save is held until the status after it.
    const r2 = q['queue-01-a-r1-r5-r8.json'].filter((st) => st.step === 'gitSummary' && st.newer === true);
    expect(r2.map((st) => st.step === 'gitSummary' && st.expect)).toEqual([0, 1, 2].map(() => ({ changes: 1, untracked: 0, renamed: 1 })));
  });
});


describe('M11 harness steps (Task 7)', () => {
  const one = (step: Record<string, unknown>) => parseQueue({ runId: 'x', steps: [step] }).steps[0];
  const bad = (step: Record<string, unknown>) => at(() => parseQueue({ runId: 'x', steps: [step] }));
  const SHA = 'ab'.repeat(32);
  const STAGE_OK = { staged: 1, failed: 0, refused: 0 };

  it('parses the stage and unstage steps: paths, an optional group, counts or an error', () => {
    expect(one({ step: 'gitStage', window: 'container', paths: ['notes.txt', 'dir with space/a#b?.txt'], group: 'changes', expect: STAGE_OK, timeoutMs: 60000 })).toEqual({
      step: 'gitStage',
      window: 'container',
      paths: ['notes.txt', 'dir with space/a#b?.txt'],
      group: 'changes',
      expect: STAGE_OK,
      timeoutMs: 60000,
    });
    expect(one({ step: 'gitStage', paths: ['a.txt'], expect: { ...STAGE_OK, unsettled: 0, unsaved: 1 }, timeoutMs: 1000 })).toEqual({
      step: 'gitStage',
      paths: ['a.txt'],
      expect: { ...STAGE_OK, unsettled: 0, unsaved: 1 },
      timeoutMs: 1000,
    });
    expect(one({ step: 'gitStage', paths: ['a.txt'], expect: { error: 'operation' }, timeoutMs: 1000 })).toMatchObject({ expect: { error: 'operation' } });
    expect(one({ step: 'gitUnstage', paths: ['a.txt'], group: 'staged', expect: { unstaged: 1, failed: 0, refused: 0 }, timeoutMs: 1000 })).toEqual({
      step: 'gitUnstage',
      paths: ['a.txt'],
      group: 'staged',
      expect: { unstaged: 1, failed: 0, refused: 0 },
      timeoutMs: 1000,
    });
    expect(one({ step: 'gitStageAll', group: 'untracked', expect: STAGE_OK, timeoutMs: 1000 })).toEqual({ step: 'gitStageAll', group: 'untracked', expect: STAGE_OK, timeoutMs: 1000 });
    expect(one({ step: 'gitUnstageAll', group: 'staged', expect: { error: 'busy' }, timeoutMs: 1000 })).toEqual({ step: 'gitUnstageAll', group: 'staged', expect: { error: 'busy' }, timeoutMs: 1000 });
  });

  it('a stage or unstage step takes 1–32 safe paths and the fixed groups, codes and counts only', () => {
    const base = { step: 'gitStage', paths: ['a.txt'], expect: STAGE_OK, timeoutMs: 1000 };
    expect(bad({ ...base, paths: [] })).toBe('steps.0.paths');
    expect(bad({ ...base, paths: Array.from({ length: MAX_WRITE_STEP_PATHS + 1 }, (_, i) => `f${i}.txt`) })).toBe('steps.0.paths');
    expect(one({ ...base, paths: Array.from({ length: MAX_WRITE_STEP_PATHS }, (_, i) => `f${i}.txt`) })).toMatchObject({ step: 'gitStage' });
    for (const path of ['../a.txt', '/a.txt', 'a\\b.txt', 5]) expect(bad({ ...base, paths: [path] })).toBe('steps.0.paths');
    expect(bad({ ...base, paths: 'a.txt' })).toBe('steps.0.paths');
    expect(bad({ ...base, group: 'conflicts' })).toBe('steps.0.group');
    expect(bad({ ...base, extra: 1 })).toBe('steps.0.extra');
    expect(bad({ ...base, expect: { staged: 1, failed: 0 } })).toBe('steps.0.expect.refused');
    expect(bad({ ...base, expect: { ...STAGE_OK, path: 1 } })).toBe('steps.0.expect.path');
    expect(bad({ ...base, expect: { error: 'no-such' } })).toBe('steps.0.expect.error');
    expect(bad({ ...base, expect: { error: 'busy', staged: 1 } })).toBe('steps.0.expect.staged');
    expect(bad({ ...base, expect: { staged: -1, failed: 0, refused: 0 } })).toBe('steps.0.expect.staged');
    // `unsettled` and `unsaved` are a stage's; an unstage counts `unstaged`.
    expect(bad({ step: 'gitUnstage', paths: ['a.txt'], expect: { unstaged: 1, failed: 0, refused: 0, unsaved: 0 }, timeoutMs: 1000 })).toBe('steps.0.expect.unsaved');
    expect(bad({ step: 'gitUnstage', paths: ['a.txt'], expect: STAGE_OK, timeoutMs: 1000 })).toBe('steps.0.expect.staged');
    expect(bad({ step: 'gitStageAll', group: 'staged', expect: STAGE_OK, timeoutMs: 1000 })).toBe('steps.0.group');
    expect(bad({ step: 'gitUnstageAll', group: 'changes', expect: { unstaged: 1, failed: 0, refused: 0 }, timeoutMs: 1000 })).toBe('steps.0.group');
    expect(bad({ step: 'gitStageAll', group: 'changes', paths: ['a.txt'], expect: STAGE_OK, timeoutMs: 1000 })).toBe('steps.0.paths');
    expect(bad({ ...base, timeoutMs: 10 })).toBe('steps.0.timeoutMs');
  });

  it('parses gitCommit: a message or the canary, never both; detached only with committed', () => {
    expect(one({ step: 'gitCommit', canary: true, expect: 'committed', detached: false, timeoutMs: 60000 })).toEqual({
      step: 'gitCommit',
      canary: true,
      expect: 'committed',
      detached: false,
      timeoutMs: 60000,
    });
    expect(one({ step: 'gitCommit', message: '', expect: 'committed', timeoutMs: 1000 })).toEqual({ step: 'gitCommit', message: '', expect: 'committed', timeoutMs: 1000 });
    for (const code of ['nothing-staged', 'operation', 'changed', 'hidden', 'no-identity', 'signing', 'failed', 'empty-message', 'unreadable-staged', 'conflicts']) {
      expect(one({ step: 'gitCommit', message: 'm', expect: code, timeoutMs: 1000 })).toMatchObject({ expect: code });
    }
    expect(bad({ step: 'gitCommit', message: 'm', canary: true, expect: 'committed', timeoutMs: 1000 })).toBe('steps.0.canary');
    expect(bad({ step: 'gitCommit', canary: false, expect: 'committed', timeoutMs: 1000 })).toBe('steps.0.canary');
    expect(bad({ step: 'gitCommit', message: 'x'.repeat(MAX_COMMIT_STEP_MESSAGE + 1), expect: 'committed', timeoutMs: 1000 })).toBe('steps.0.message');
    expect(bad({ step: 'gitCommit', message: 'a\0b', expect: 'committed', timeoutMs: 1000 })).toBe('steps.0.message');
    expect(bad({ step: 'gitCommit', message: 'm', expect: 'done', timeoutMs: 1000 })).toBe('steps.0.expect');
    expect(bad({ step: 'gitCommit', message: 'm', expect: 'signing', detached: false, timeoutMs: 1000 })).toBe('steps.0.detached');
    expect(bad({ step: 'gitCommit', message: 'm', expect: 'committed', amend: true, timeoutMs: 1000 })).toBe('steps.0.amend');
  });

  it('parses uiGitCall: stage takes plain or clean, commit takes staged', () => {
    expect(one({ step: 'uiGitCall', command: 'stage', pick: 'plain', expect: { reason: 'bad-args' } })).toEqual({ step: 'uiGitCall', command: 'stage', pick: 'plain', expect: { reason: 'bad-args' } });
    expect(one({ step: 'uiGitCall', command: 'stage', pick: 'clean', expect: { staged: 0, refused: 1 } })).toEqual({ step: 'uiGitCall', command: 'stage', pick: 'clean', expect: { staged: 0, refused: 1 } });
    expect(one({ step: 'uiGitCall', command: 'commit', pick: 'staged', expect: { reason: 'changed' } })).toEqual({ step: 'uiGitCall', command: 'commit', pick: 'staged', expect: { reason: 'changed' } });
    expect(bad({ step: 'uiGitCall', command: 'commit', pick: 'plain', expect: { reason: 'changed' } })).toBe('steps.0.pick');
    expect(bad({ step: 'uiGitCall', command: 'stage', pick: 'staged', expect: { reason: 'changed' } })).toBe('steps.0.pick');
    expect(bad({ step: 'uiGitCall', command: 'unstage', pick: 'clean', expect: { refused: 1 } })).toBe('steps.0.command');
    expect(bad({ step: 'uiGitCall', command: 'commit', pick: 'staged', expect: { staged: 0 } })).toBe('steps.0.expect.staged');
    expect(bad({ step: 'uiGitCall', command: 'stage', pick: 'clean', expect: {} })).toBe('steps.0.expect');
    expect(bad({ step: 'uiGitCall', command: 'stage', pick: 'clean', expect: { reason: 'Bad Args' } })).toBe('steps.0.expect.reason');
  });

  it('parses the host checks, the lock and the plants', () => {
    expect(one({ step: 'hostIndex', staged: 2, sameBytes: true })).toEqual({ step: 'hostIndex', staged: 2, sameBytes: true });
    expect(one({ step: 'hostIndex', staged: 0 })).toEqual({ step: 'hostIndex', staged: 0 });
    expect(bad({ step: 'hostIndex', staged: 0, sameBytes: false })).toBe('steps.0.sameBytes');
    expect(bad({ step: 'hostIndex' })).toBe('steps.0.staged');
    expect(one({ step: 'hostHead', parents: 2 })).toEqual({ step: 'hostHead', parents: 2 });
    expect(one({ step: 'hostHead', parents: 1, messageCanary: true, encryptedTree: true })).toEqual({ step: 'hostHead', parents: 1, messageCanary: true, encryptedTree: true });
    // C8's first commit has no parent.
    expect(one({ step: 'hostHead', parents: 0, encryptedTree: true })).toEqual({ step: 'hostHead', parents: 0, encryptedTree: true });
    for (const parents of [-1, 3, '1', 1.5]) expect(bad({ step: 'hostHead', parents })).toBe('steps.0.parents');
    for (const step of ['lockIndex', 'unlockIndex', 'plantCommit', 'unplantCommit', 'plantPlainFile', 'unplantPlainFile']) {
      expect(one({ step, window: 'container' })).toEqual({ step, window: 'container' });
      expect(bad({ step, path: 'x' })).toBe('steps.0.path');
    }
  });

  it('gitSummary expects staged; gitOpen opens the index side; the scan and host git take the M11 values', () => {
    expect(one({ step: 'gitSummary', expect: { staged: 7, changes: 0 }, timeoutMs: 1000 })).toEqual({ step: 'gitSummary', expect: { staged: 7, changes: 0 }, timeoutMs: 1000 });
    expect(one({ step: 'gitOpen', path: 'notes.txt', side: 'index', sha256: SHA, timeoutMs: 1000 })).toEqual({ step: 'gitOpen', path: 'notes.txt', side: 'index', sha256: SHA, timeoutMs: 1000 });
    expect(SCAN_VALUES).toContain('m11CanaryMessage');
    expect(HOST_GIT_COMMANDS).toEqual(expect.arrayContaining(['restore', 'config', 'rebase']));
    expect(one({ step: 'hostGit', args: ['restore', '--staged', '--', '.'] })).toMatchObject({ args: ['restore', '--staged', '--', '.'] });
    expect(one({ step: 'hostGit', args: ['config', '--local', 'user.name', ''] })).toMatchObject({ args: ['config', '--local', 'user.name', ''] });
    const scan = parseQueue({ runId: 'x', m4Seed: SHA, steps: [{ step: 'secretScan', values: ['m11CanaryMessage'], targets: [{ kind: 'profile', label: 'logs', dir: 'logs' }] }] });
    expect(scan.steps[0]).toMatchObject({ values: ['m11CanaryMessage'] });
  });

  it('readGitSummary needs staged and summaryMatches compares it', () => {
    const counts = { seq: 1, available: true, conflicts: 0, changes: 0, untracked: 0, renamed: 0, unreadable: 0, quickDiffServed: 0, pairNotices: 0, staged: 7 };
    expect(readGitSummary(counts)).toMatchObject({ staged: 7 });
    const { staged: _, ...without } = counts;
    expect(readGitSummary(without)).toBeUndefined();
    const read = readGitSummary(counts);
    expect(read !== undefined && summaryMatches(read, { staged: 7, changes: 0 })).toBe(true);
    expect(read !== undefined && summaryMatches(read, { staged: 6 })).toBe(false);
  });

  it('m11MessageCanary is the hex SHA-256 of <seed>:m11-message, unlike the other canaries', () => {
    expect(m11MessageCanary(SHA)).toBe(createHash('sha256').update(`${SHA}:m11-message`).digest('hex'));
    expect(m11MessageCanary(SHA)).not.toBe(m4DerivedCanary(SHA, 'head'));
    expect(m11MessageCanary(SHA)).not.toBe(m9DerivedCanary(SHA, 'subject'));
    expect(m11MessageCanary('cd'.repeat(32))).not.toBe(m11MessageCanary(SHA));
  });

  it('commitStepMessage: the canary line, the message, or empty (a merge keeps its own)', () => {
    expect(commitStepMessage({ canary: true }, SHA)).toBe(`M11 ${m11MessageCanary(SHA)}`);
    expect(commitStepMessage({ message: 'm11 c8 first' }, undefined)).toBe('m11 c8 first');
    expect(commitStepMessage({}, SHA)).toBe('');
    expect(() => commitStepMessage({ canary: true }, undefined)).toThrow(expect.objectContaining({ name: 'NoM4Seed' }));
  });

  it('writeStepArgs: one URI per path, then { group } when the step names one', () => {
    const uri = (rel: string) => `uri:${rel}`;
    expect(writeStepArgs(['a.txt', 'b/c.txt'], 'staged', uri)).toEqual(['uri:a.txt', 'uri:b/c.txt', { group: 'staged' }]);
    expect(writeStepArgs(['a.txt'], undefined, uri)).toEqual(['uri:a.txt']);
  });

  it('writeStepResult: counts or an error code, compared with expect; anything else is invalid', () => {
    const answer = { staged: 2, failed: 0, refused: 1, unsettled: 0, unsaved: 0 };
    expect(writeStepResult('stage', answer, { staged: 2, failed: 0, refused: 1 })).toEqual({ ok: true, outcome: answer });
    expect(writeStepResult('stage', answer, { staged: 2, failed: 0, refused: 0 }).ok).toBe(false);
    // Named, `unsettled` and `unsaved` are compared too.
    expect(writeStepResult('stage', { ...answer, unsaved: 1 }, { staged: 2, failed: 0, refused: 1 }).ok).toBe(true);
    expect(writeStepResult('stage', { ...answer, unsaved: 1 }, { staged: 2, failed: 0, refused: 1, unsaved: 0 }).ok).toBe(false);
    expect(writeStepResult('stage', { error: 'operation' }, { error: 'operation' })).toEqual({ ok: true, outcome: { error: 'operation' } });
    expect(writeStepResult('stage', { error: 'operation' }, { staged: 0, failed: 0, refused: 0 }).ok).toBe(false);
    expect(writeStepResult('stage', answer, { error: 'busy' }).ok).toBe(false);
    expect(writeStepResult('unstage', { unstaged: 1, failed: 0, refused: 0 }, { unstaged: 1, failed: 0, refused: 0 })).toEqual({ ok: true, outcome: { unstaged: 1, failed: 0, refused: 0 } });
    for (const raw of [undefined, null, 'ok', { staged: 2, failed: 0 }, { ...answer, staged: -1 }, { ...answer, staged: 1.5 }, { error: 'gone' }, { error: 5 }]) {
      expect(writeStepResult('stage', raw, { staged: 2, failed: 0, refused: 1 }), JSON.stringify(raw)).toEqual({ ok: false, outcome: 'invalid' });
    }
  });

  // The log holds what these return: an answer with a path or a message in it must not carry it into the log.
  it('the logged outcomes carry numbers and codes only, whatever else an answer holds', () => {
    const leak = 'plain/secret-name.txt';
    const stage = writeStepResult('stage', { staged: 1, failed: 0, refused: 0, unsettled: 0, unsaved: 0, path: leak }, { staged: 1, failed: 0, refused: 0 });
    const commit = commitStepResult({ result: 'committed', commit: 'a'.repeat(40), detached: false, message: leak }, 'committed');
    const refusal = commitStepResult({ result: 'changed', message: leak }, 'changed');
    const ui = uiGitCallResult({ ok: true, staged: 0, failed: 0, refused: 1, paths: [leak] }, { refused: 1 });
    for (const logged of [stage, commit, refusal, ui]) {
      expect(logged.ok).toBe(true);
      expect(JSON.stringify(logged)).not.toContain(leak);
    }
    expect(JSON.stringify(commit)).not.toContain('a'.repeat(40));
  });

  it('commitStepResult: the code, and when committed, detached; an unknown answer is invalid', () => {
    const committed = { result: 'committed', commit: 'b'.repeat(64), detached: true };
    expect(commitStepResult(committed, 'committed')).toEqual({ ok: true, result: 'committed', detached: true });
    expect(commitStepResult(committed, 'committed', true).ok).toBe(true);
    expect(commitStepResult(committed, 'committed', false).ok).toBe(false);
    expect(commitStepResult(committed, 'changed').ok).toBe(false);
    expect(commitStepResult({ result: 'signing' }, 'signing')).toEqual({ ok: true, result: 'signing' });
    expect(commitStepResult({ result: 'signing' }, 'no-identity')).toEqual({ ok: false, result: 'signing' });
    for (const raw of [undefined, { result: 'odd' }, { result: 'committed', commit: 'xyz', detached: false }, { result: 'committed', commit: 'a'.repeat(40) }]) {
      expect(commitStepResult(raw, 'committed'), JSON.stringify(raw)).toEqual({ ok: false, result: 'invalid' });
    }
  });

  it('uiGitCallResult: a stage answer counts, a refusal its code; each named field must match', () => {
    expect(uiGitCallResult({ ok: true, staged: 0, failed: 0, refused: 1 }, { staged: 0, refused: 1 })).toEqual({ ok: true, got: { staged: 0, failed: 0, refused: 1 } });
    expect(uiGitCallResult({ ok: true, staged: 1, failed: 0, refused: 0 }, { refused: 1 }).ok).toBe(false);
    expect(uiGitCallResult({ ok: false, reason: 'changed' }, { reason: 'changed' })).toEqual({ ok: true, got: { reason: 'changed' } });
    expect(uiGitCallResult({ ok: false, reason: 'bad-args' }, { reason: 'changed' }).ok).toBe(false);
    // A commit that went through is never what the stale call expects.
    expect(uiGitCallResult({ ok: true, commit: 'a'.repeat(40), detached: false }, { reason: 'changed' }).ok).toBe(false);
    for (const raw of [undefined, { ok: 'yes' }, { ok: false }, { ok: false, reason: 'Not A Code' }, { ok: true, staged: -1 }]) {
      expect(uiGitCallResult(raw, { refused: 1 }), JSON.stringify(raw)).toEqual({ ok: false, got: 'invalid' });
    }
  });

  it('nulPaths splits NUL-terminated git output', () => {
    expect(nulPaths(Buffer.from('a\0b c/d\0'))).toEqual(['a', 'b c/d']);
    expect(nulPaths(Buffer.from(''))).toEqual([]);
    expect(nulPaths(Buffer.from('a\0b'))).toEqual(['a', 'b']);
  });

  it('commitObjectFacts counts parent lines of the header and finds the canary in the message only', () => {
    const header = `tree ${'1'.repeat(40)}\nparent ${'2'.repeat(40)}\nparent ${'3'.repeat(40)}\nauthor A <a@example.invalid> 1 +0000\ncommitter A <a@example.invalid> 1 +0000`;
    expect(commitObjectFacts(`${header}\n\nMerge branch 'x'\n\nparent ${'4'.repeat(40)}\n`)).toEqual({ parents: 2, messageCanary: false });
    expect(commitObjectFacts(`${header}\n\nM11 CANARY\n`, 'CANARY')).toEqual({ parents: 2, messageCanary: true });
    expect(commitObjectFacts(`tree ${'1'.repeat(40)}\nauthor CANARY <a@example.invalid> 1 +0000\n\nfirst\n`, 'CANARY')).toEqual({ parents: 0, messageCanary: false });
  });

  it('unlockIndex removes only its own lock; unplantCommit only signed hooks', () => {
    expect(ownsIndexLock(INDEX_LOCK_TEXT)).toBe(true);
    expect(ownsIndexLock('')).toBe(false);
    expect(ownsIndexLock(undefined)).toBe(false);
    expect(ownsIndexLock(`${INDEX_LOCK_TEXT}x`)).toBe(false);
    const plant = commitPlant('/tmp/markers', '/tmp/m11-gpg.sh');
    expect(plant.hooks.map(([name]) => name)).toEqual([...COMMIT_PLANT_HOOKS]);
    expect(COMMIT_PLANT_HOOKS).toEqual(['pre-commit', 'prepare-commit-msg', 'commit-msg', 'post-commit']);
    for (const [, text] of plant.hooks) expect(isPlantedCommitFile(text)).toBe(true);
    expect(isPlantedCommitFile(plant.gpgScript)).toBe(true);
    expect(isPlantedCommitFile('#!/bin/sh\nexit 0\n')).toBe(false);
    expect(isPlantedCommitFile(`#!/bin/sh\nexit 0\n${COMMIT_PLANT_SIGNATURE}\n`)).toBe(false);
    expect(isPlantedCommitFile(undefined)).toBe(false);
  });

  it('commitPlant: each part leaves its own marker; editor and gpg come from local config', () => {
    const plant = commitPlant('C:\\m\\markers', 'C:\\m\\m11-gpg.sh');
    expect(plant.hooks.find(([name]) => name === 'commit-msg')?.[1]).toContain(": > 'C:/m/markers/commit-msg-'$$");
    expect(plant.config).toEqual([
      ['core.editor', "mkdir -p 'C:/m/markers' && : > 'C:/m/markers/editor-'$$; true"],
      ['gpg.program', 'C:/m/m11-gpg.sh'],
    ]);
    expect(plant.gpgScript).toContain("'C:/m/markers/gpg-'$$");
    expect(plant.gpgScript.endsWith('exit 1\n')).toBe(true);
    expect(() => commitPlant("/m/o'k", '/m/g.sh')).toThrow(expect.objectContaining({ name: 'MarkerPathQuote' }));
    expect(() => commitPlant('/m', '/m/"g.sh')).toThrow(expect.objectContaining({ name: 'MarkerPathQuote' }));
  });

  it('a stale commit call sends the fixed message', () => {
    expect(UI_GIT_STALE_MESSAGE).toBe('M11 stale');
  });
});

// The clone settings scripts/e2e/m3b.mjs (CLONE_CONFIG) gives every measured clone, lower-case keys.
const DRIVER_CLONE_CONFIG: ReadonlyArray<[string, string]> = [
  ['user.name', 'sbuild-e2e'],
  ['user.email', 'sbuild-e2e@example.invalid'],
  ['commit.gpgsign', 'false'],
];

describe('M11 queue templates', () => {
  const dir = join(__dirname, '..', '..', '..', 'scripts', 'e2e', 'm11');
  const files = existsSync(dir) ? readdirSync(dir).filter((f) => /^queue-.*\.json$/.test(f)).sort() : [];
  const fill = (text: string) =>
    text
      .replace(/"\{\{num:[A-Za-z]+\}\}"/g, '0')
      .replace(/\{\{projectId\}\}/g, '00000000-0000-4000-8000-000000000000')
      .replace(/\{\{m4Seed\}\}/g, 'ab'.repeat(32))
      .replace(/\{\{(clone|repo|work|appData|localAppData|temp|m4Fixture)\}\}/g, '/m11/stand-in')
      .replace(/\{\{[A-Za-z]+(:[a-z]+)?\}\}/g, 'x');
  const parsed = () => files.map((f) => ({ f, q: parseQueue(JSON.parse(fill(readFileSync(join(dir, f), 'utf8')))) }));

  it('there are four, named by clone and C number', () => {
    expect(files).toEqual(['queue-01-a-c1-c5.json', 'queue-02-a-c6-c7.json', 'queue-03-b-c8.json', 'queue-04-c-c4.json']);
  });
  for (const f of files) {
    it(`${f} parses and carries the seed`, () => {
      const q = parseQueue(JSON.parse(fill(readFileSync(join(dir, f), 'utf8'))));
      expect(q.steps.length).toBeGreaterThan(0);
      expect(q.m4Seed).toBeDefined();
    });
  }
  it('every git command step in a new window comes after a gitSummary', () => {
    const needsState = new Set(['gitOpen', 'gitAction', 'gitStage', 'gitUnstage', 'gitStageAll', 'gitUnstageAll', 'gitCommit', 'uiGitCall']);
    for (const { f, q } of parsed()) {
      let ready = false;
      q.steps.forEach((s, i) => {
        if (s.step === 'startEditing' || s.step === 'stopEditing' || (s.step === 'command' && s.id === 'sbuild.importCode')) ready = false;
        if (s.step === 'gitSummary') ready = true;
        if (needsState.has(s.step)) expect(ready, `${f} step ${i}`).toBe(true);
      });
    }
  });
  // Cursor measurement 2026-12-17: a stage-all started about 14 ms after a stage returned acted on the rows still
  // shown (2, not 1). This checks that a wait is there, not that it sees a newer state: after a stage that fails
  // (C11, under the lock) the same counts are the right ones.
  it('a stage-all or unstage-all after another stage or unstage waits for a gitSummary', () => {
    const rows = new Set(['gitStage', 'gitUnstage', 'gitStageAll', 'gitUnstageAll']);
    const changesRows = (s: ReturnType<typeof parseQueue>['steps'][number]): boolean =>
      rows.has(s.step) || (s.step === 'uiGitCall' && s.command === 'stage');
    for (const { f, q } of parsed()) {
      let changed = -1;
      q.steps.forEach((s, i) => {
        if (s.step === 'gitSummary' || s.step === 'startEditing' || s.step === 'stopEditing') changed = -1;
        if ((s.step === 'gitStageAll' || s.step === 'gitUnstageAll') && changed >= 0) expect.fail(`${f} step ${i} after step ${changed}`);
        if (changesRows(s)) changed = i;
      });
    }
  });
  it('what a queue plants, locks or sets on the host it takes back in the same queue', () => {
    const pairs: Array<[string, string]> = [
      ['plantCommit', 'unplantCommit'],
      ['lockIndex', 'unlockIndex'],
      ['plantPlainFile', 'unplantPlainFile'],
    ];
    for (const { f, q } of parsed()) {
      for (const [on, off] of pairs) {
        const first = q.steps.findIndex((s) => s.step === on);
        if (first < 0) continue;
        expect(q.steps.findIndex((s, i) => i > first && s.step === off), `${f} ${on}`).toBeGreaterThan(first);
      }
      // The driver's own clone settings (m3b.mjs CLONE_CONFIG) are put back, never unset: unset leaves the global ones
      // (a real name in a pushed commit, global signing). git keys are case-insensitive.
      const configs = q.steps.flatMap((s, i) =>
        s.step === 'hostGit' && s.args[0] === 'config' ? [{ i, args: s.args.slice(1).filter((a) => a !== '--local') }] : [],
      );
      for (const [key, driver] of DRIVER_CLONE_CONFIG) {
        const own = configs.filter((c) => c.args.some((a) => a.toLowerCase() === key));
        expect(own.filter((c) => c.args.includes('--unset')), `${f} ${key}`).toEqual([]);
        const last = own.at(-1);
        if (last !== undefined) expect(last.args, `${f} ${key}`).toEqual([last.args[0], driver]);
      }
    }
  });
  it('the driver still sets the clone settings the queues put back', () => {
    const m3b = readFileSync(join(__dirname, '..', '..', '..', 'scripts', 'e2e', 'm3b.mjs'), 'utf8');
    for (const [key, value] of DRIVER_CLONE_CONFIG) expect(m3b.toLowerCase()).toContain(`['${key}', '${value}']`);
  });
  it('the C10 message scan leaves out only the clones\' git folders and the bare repositories under the temp folder', () => {
    const scans = parsed().flatMap(({ f, q }) =>
      q.steps.flatMap((s) => (s.step === 'secretScan' && s.values.includes('m11CanaryMessage') ? [{ f, s }] : [])),
    );
    expect(scans.length).toBe(2);
    for (const { f, s } of scans) {
      expect(s.targets.some((t) => t.kind === 'git'), f).toBe(false);
      const temp = s.targets.find((t) => t.kind === 'path' && t.label === 'temp');
      const skip = temp?.kind === 'path' ? temp.options?.skipDirs ?? [] : [];
      for (const clone of ['a', 'b', 'c']) expect(skip, f).toContain(`sbuild-e2e/m3b/clones/${clone}/.git`);
      expect(skip, f).toContain('sbuild-e2e/m3b/bare/m11.git');
      // Nothing outside git is left out besides the profiles (scanned as their own targets).
      for (const dir of skip) expect(dir === 'sbuild-e2e/profiles' || /^sbuild-e2e\/m3b\/(clones\/[a-z]+\/\.git|bare\/[a-z0-9]+\.git)$/.test(dir), `${f} ${dir}`).toBe(true);
    }
  });
  it('a markerCheck follows the plant, with commits in between (C9)', () => {
    for (const { f, q } of parsed()) {
      const plant = q.steps.findIndex((s) => s.step === 'plantCommit');
      if (plant < 0) continue;
      const unplant = q.steps.findIndex((s) => s.step === 'unplantCommit');
      const between = q.steps.slice(plant, unplant);
      expect(between.some((s) => s.step === 'gitCommit' && s.expect === 'committed'), f).toBe(true);
      expect(between.some((s) => s.step === 'markerCheck' && s.expect === 'none'), f).toBe(true);
    }
  });
  it('covers C1–C11 across the queues', () => {
    const all = parsed().flatMap(({ q }) => q.steps);
    const has = (pred: (s: (typeof all)[number]) => boolean) => all.some(pred);
    expect(has((s) => s.step === 'gitOpen' && s.side === 'index')).toBe(true); // C1, C2
    expect(has((s) => s.step === 'hostIndex' && s.sameBytes === true)).toBe(true); // C1
    expect(has((s) => s.step === 'gitQuickDiff')).toBe(true); // C2
    expect(has((s) => s.step === 'gitStage' && s.paths.length > 1)).toBe(true); // C3
    expect(has((s) => s.step === 'gitStageAll') && has((s) => s.step === 'gitUnstageAll') && has((s) => s.step === 'gitUnstage')).toBe(true); // C3
    expect(has((s) => s.step === 'hostHead' && s.messageCanary === true && s.encryptedTree === true)).toBe(true); // C4
    expect(has((s) => s.step === 'gitSummary' && s.expect.staged !== undefined && s.expect.renamed !== undefined && s.expect.renamed > 0)).toBe(true); // C5
    expect(has((s) => s.step === 'hostHead' && s.parents === 2)).toBe(true); // C6
    for (const code of ['operation', 'nothing-staged', 'unreadable-staged', 'no-identity', 'signing']) {
      expect(has((s) => s.step === 'gitCommit' && s.expect === code), code).toBe(true); // C7
    }
    expect(has((s) => s.step === 'uiGitCall' && s.command === 'commit' && s.expect.reason === 'hidden')).toBe(true); // C7 hidden
    expect(has((s) => s.step === 'gitStage' && 'error' in s.expect && s.expect.error === 'operation')).toBe(true); // C7
    expect(has((s) => s.step === 'uiGitCall' && s.pick === 'staged')).toBe(true); // C7 changed
    expect(has((s) => s.step === 'markerCheck')).toBe(true); // C9
    expect(has((s) => s.step === 'secretScan' && s.values.includes('m11CanaryMessage'))).toBe(true); // C10
    expect(has((s) => s.step === 'lockIndex')).toBe(true); // C11
    expect(has((s) => s.step === 'uiGitCall' && s.pick === 'clean') && has((s) => s.step === 'uiGitCall' && s.pick === 'plain')).toBe(true); // C11
  });
});

// C12: after M11 a host `add`, `rm` or `mv` before a commit shows in "스테이징된 변경", so the old queues' summaries
// between those and the commit count `staged` (plan Task 7 Step 3).
describe('M11 C12: the old queues count what the host staged', () => {
  const root = join(__dirname, '..', '..', '..', 'scripts', 'e2e');
  const fill = (text: string) =>
    text
      .replace(/"\{\{num:[A-Za-z]+\}\}"/g, '0')
      .replace(/\{\{projectId\}\}/g, '00000000-0000-4000-8000-000000000000')
      .replace(/\{\{m4Seed\}\}/g, 'ab'.repeat(32))
      .replace(/\{\{(clone|repo|work|appData|localAppData|temp|m4Fixture|m9Fixture|m10Fixture)\}\}/g, '/c12/stand-in')
      .replace(/\{\{[A-Za-z]+(:[a-z]+)?\}\}/g, 'x');
  const queues = ['m4', 'm9', 'm10'].flatMap((m) =>
    existsSync(join(root, m))
      ? readdirSync(join(root, m))
          .filter((f) => /^queue-.*\.json$/.test(f))
          .map((f) => ({ f: `${m}/${f}`, q: parseQueue(JSON.parse(fill(readFileSync(join(root, m, f), 'utf8')))) }))
      : [],
  );
  const STAGES = new Set(['add', 'rm', 'mv']);
  const ENDS = new Set(['commit', 'reset', 'restore', 'stash']);

  it('every summary between a host add and the commit that expects changes also expects staged', () => {
    expect(queues.length).toBeGreaterThan(20);
    for (const { f, q } of queues) {
      let staged = false;
      q.steps.forEach((s, i) => {
        if (s.step === 'hostGit' && STAGES.has(s.args[0])) staged = true;
        if (s.step === 'hostGit' && ENDS.has(s.args[0])) staged = false;
        if (s.step === 'stopEditing' || s.step === 'startEditing') staged = false;
        if (staged && s.step === 'gitSummary' && s.expect.changes !== undefined) expect(s.expect.staged, `${f} step ${i}`).toBeDefined();
      });
    }
  });
  it('the three steps the plan names: M4 01 step 22 and the quick diff before the add, M10 03 step 3', () => {
    const q = (f: string) => queues.find((x) => x.f === f)?.q.steps ?? [];
    const m4 = q('m4/queue-01-a-e1-e2.json');
    const add = m4.findIndex((s, i) => i > 15 && s.step === 'hostGit' && s.args[0] === 'add');
    expect(m4[add + 2]).toMatchObject({ step: 'gitSummary', expect: { staged: 7, changes: 0, untracked: 1, conflicts: 0, unreadable: 0 } });
    // A fully staged file has no quick diff original: the quick diff is measured before the add.
    const quick = m4.findIndex((s) => s.step === 'gitSummary' && s.expect.quickDiffServed !== undefined);
    expect(quick).toBeGreaterThan(0);
    expect(quick).toBeLessThan(add);
    expect(m4[quick - 1]).toMatchObject({ step: 'openFile', path: 'src/main.txt' });
    const m10 = q('m10/queue-03-a-r7-r9.json');
    expect(m10[3]).toMatchObject({ step: 'gitSummary', expect: { staged: 2, changes: 0, untracked: 0, renamed: 0, unreadable: 0 }, holdMs: 10000 });
  });
});


// M13 Task 11: a start that is expected to stop (design 7.2 E5, E10, E12).
describe('M13 expected stops', () => {
  const q = (step: Record<string, unknown>, defaults: Record<string, string> = {}) =>
    parseQueue({ runId: 'm13-x', defaults, steps: [{ step: 'startEditing', window: 'local', ...step }] });

  it('a start names the stop it expects, one of the stops with a button to open', () => {
    const parsed = q({ expectStop: 'devTargetRejected', answers: { devTargetRejected: 'open' } }).steps[0];
    expect(parsed).toMatchObject({ step: 'startEditing', expectStop: 'devTargetRejected' });
    expect(q({ expectStop: 'projectConfigInvalid' }).steps[0]).toMatchObject({ expectStop: 'projectConfigInvalid' });
    for (const bad of ['importDone', 'cloneForeignEntries', 'nope', 3]) expect(() => q({ expectStop: bad })).toThrow(QueueError);
  });

  it('the answer decides whether the window switches', () => {
    const step = (s: Record<string, unknown>, d?: Record<string, string>) => q(s, d).steps[0]!;
    const defaults = { devTargetRejected: 'open' };
    expect(expectedStopOpens(step({}), {})).toBeUndefined();
    expect(expectedStopOpens(step({ expectStop: 'devTargetRejected' }), {})).toBe(false);
    expect(expectedStopOpens(step({ expectStop: 'devTargetRejected', answers: { devTargetRejected: 'open' } }), {})).toBe(true);
    expect(expectedStopOpens(step({ expectStop: 'devTargetRejected' }, defaults), defaults)).toBe(true);
    expect(expectedStopOpens(step({ expectStop: 'devTargetRejected', answers: { devTargetRejected: 'dismiss' } }, defaults), defaults)).toBe(false);
  });

  it('the result: the expected stop is no error, and a dismissed one starts nothing (A2)', () => {
    const stop = { id: 'devTargetRejected', severity: 'error' };
    // No stop expected: as before.
    expect(startStepResult({ messages: [], started: true })).toEqual({ ok: true });
    expect(startStepResult({ messages: [], started: false })).toEqual({ ok: false, error: 'NotStarted' });
    expect(startStepResult({ messages: [stop], started: true })).toEqual({ ok: false, error: 'ErrorShown' });
    // Opened without the target.
    expect(startStepResult({ expectStop: 'devTargetRejected', opens: true, messages: [stop], started: true })).toEqual({ ok: true, stopShown: true });
    expect(startStepResult({ expectStop: 'devTargetRejected', opens: true, messages: [stop], started: false })).toEqual({ ok: false, error: 'NotStarted', stopShown: true });
    // Dismissed.
    expect(startStepResult({ expectStop: 'devTargetRejected', opens: false, messages: [stop], started: false })).toEqual({ ok: true, stopShown: true });
    expect(startStepResult({ expectStop: 'devTargetRejected', opens: false, messages: [stop], started: true })).toEqual({ ok: false, error: 'StartedAnyway', stopShown: true });
    // Another stop, or none.
    expect(startStepResult({ expectStop: 'devTargetRejected', opens: true, messages: [{ id: 'devTargetUnsupported', severity: 'error' }], started: true })).toEqual({
      ok: false,
      error: 'ErrorShown',
    });
    expect(startStepResult({ expectStop: 'devTargetRejected', opens: true, messages: [], started: true })).toEqual({ ok: false, error: 'NoStop', stopShown: false });
    // The same id as a warning (a start going on with the defaults) is not the stop and its button (Bugbot).
    const configWarning = { id: 'projectConfigInvalid', severity: 'warning' };
    expect(startStepResult({ expectStop: 'projectConfigInvalid', opens: true, messages: [configWarning], started: true })).toEqual({
      ok: false,
      error: 'NoStop',
      stopShown: false,
    });
    expect(startStepResult({ expectStop: 'projectConfigInvalid', opens: true, messages: [{ id: 'projectConfigInvalid', severity: 'error' }], started: true })).toEqual({
      ok: true,
      stopShown: true,
    });
    // A warning beside it is not an error.
    expect(startStepResult({ expectStop: 'devTargetRejected', opens: true, messages: [stop, { id: 'projectConfigDevInvalid', severity: 'warn' }], started: true })).toEqual({
      ok: true,
      stopShown: true,
    });
  });

  it('a start switches the window unless its expected stop is dismissed; so does the start without the target', () => {
    const one = (step: Record<string, unknown>, defaults: Record<string, string> = {}) =>
      parseQueue({ runId: 'm13-x', defaults, steps: [step] }).steps[0]!;
    expect(switchesWindow(one({ step: 'startEditing' }), 'local', {})).toBe(true);
    expect(switchesWindow(one({ step: 'startEditing' }), 'container', {})).toBe(false);
    expect(switchesWindow(one({ step: 'startEditing', expectStop: 'devTargetRejected' }), 'local', {})).toBe(false);
    expect(switchesWindow(one({ step: 'startEditing', expectStop: 'devTargetRejected', answers: { devTargetRejected: 'open' } }), 'local', {})).toBe(true);
    // The command opens the container window as startEditing does (M13 design 5.10).
    expect(switchesWindow(one({ step: 'command', id: 'sbuild.startEditingWithoutTarget' }), 'local', {})).toBe(true);
    expect(switchesWindow(one({ step: 'command', id: 'sbuild.startEditingWithoutTarget' }), 'container', {})).toBe(false);
    // Unchanged: the import opens its window too, but its step was never a switching one.
    expect(switchesWindow(one({ step: 'command', id: 'sbuild.importCode' }), 'local', {})).toBe(false);
    expect(switchesWindow(one({ step: 'stopEditing' }), 'container', {})).toBe(true);
    expect(switchesWindow(one({ step: 'stopEditing' }), 'local', {})).toBe(false);
    expect(switchesWindow(one({ step: 'endNow', reason: 'revoked' }), 'container', {})).toBe(true);
    expect(switchesWindow(one({ step: 'mark', label: 'x' }), 'local', {})).toBe(false);
  });

  describe('stopEditing that is answered, asked again or given up (session end Task 11)', () => {
    const queue = (step: Record<string, unknown>) => parseQueue({ runId: 'se-x', steps: [{ step: 'stopEditing', ...step }] }).steps[0]!;
    const bad = (step: Record<string, unknown>) => {
      try {
        queue(step);
      } catch (err) {
        return (err as QueueError).message;
      }
      return undefined;
    };

    it('expectKept: the session goes on in this window, so nothing switches', () => {
      const kept = queue({ expectKept: true, answers: { endWriting: 'keep' } });
      expect(kept).toEqual({ step: 'stopEditing', expectKept: true, answers: { endWriting: 'keep' } });
      expect(switchesWindow(kept, 'container', {})).toBe(false);
      expect(switchesWindow(queue({}), 'container', {})).toBe(true);
      expect(bad({ expectKept: false })).toContain('steps.0.expectKept');
    });

    it('expectKept with switchTimeoutMs is an error', () => {
      expect(bad({ expectKept: true, switchTimeoutMs: 60_000 })).toContain('steps.0.switchTimeoutMs');
    });

    it('expectKept with continueOnFail is an error: a session that ended leaves no window for the steps after it', () => {
      expect(bad({ expectKept: true, continueOnFail: true })).toContain('steps.0.continueOnFail');
      expect(queue({ continueOnFail: true })).toMatchObject({ continueOnFail: true });
    });

    it('a stop of a container window that should keep it is noted, so that the next window can tell that it did not', () => {
      expect(keepsWindow(queue({ expectKept: true }), 'container')).toBe(true);
      expect(keepsWindow(queue({ expectKept: true }), 'local')).toBe(false);
      expect(keepsWindow(queue({}), 'container')).toBe(false);
    });

    it('again: the command once more in the middle of the step, and its choice', () => {
      const now = queue({ again: { afterMs: 5_000, choice: 'now' }, switchTimeoutMs: 60_000 });
      expect(now).toEqual({ step: 'stopEditing', again: { afterMs: 5_000, choice: 'now' }, switchTimeoutMs: 60_000 });
      expect(stepAnswers(now)).toEqual({ endWritingChoice: 'now' });
      expect(stepAnswers(queue({}))).toEqual({});
      expect(bad({ again: { afterMs: 5_000 } })).toContain('steps.0.again.choice');
      expect(bad({ again: { afterMs: 5_000, choice: 'dismiss' } })).toContain('steps.0.again.choice');
      expect(bad({ again: { choice: 'now' } })).toContain('steps.0.again.afterMs');
      expect(bad({ again: { afterMs: 5_000, choice: 'now', more: 1 } })).toContain('steps.0.again');
    });

    it('a choice that does not fit what the step expects is an error: it would only fail at the timeout', () => {
      expect(queue({ expectKept: true, again: { afterMs: 0, choice: 'keep' } })).toMatchObject({ expectKept: true });
      expect(bad({ again: { afterMs: 0, choice: 'keep' } })).toContain('steps.0.again.choice');
      expect(bad({ expectKept: true, again: { afterMs: 0, choice: 'now' } })).toContain('steps.0.again.choice');
    });

    it('an answer to the pick is one of the two button ids', () => {
      expect(queue({ answers: { endWritingChoice: 'now' } })).toMatchObject({ answers: { endWritingChoice: 'now' } });
      expect(bad({ answers: { endWritingChoice: '지금 끝내기' } })).toContain('steps.0.answers.endWritingChoice');
    });
  });

  it('countText: how many files below a folder hold a text', () => {
    const one = (step: Record<string, unknown>) => parseQueue({ runId: 'se-x', steps: [{ step: 'countText', ...step }] }).steps[0];
    expect(one({ dir: 'se', text: 'e2 round 1' })).toEqual({ step: 'countText', dir: 'se', text: 'e2 round 1' });
    expect(one({ dir: 'se', text: 'x', expect: 1000 })).toEqual({ step: 'countText', dir: 'se', text: 'x', expect: 1000 });
    for (const wrong of [{ dir: '../se', text: 'x' }, { dir: 'se', text: '' }, { dir: 'se', text: 'a\nb' }, { dir: 'se', text: 'x', expect: -1 }, { dir: 'se' }]) {
      expect(() => one(wrong), JSON.stringify(wrong)).toThrow(QueueError);
    }
  });

  it('a queue can reload the container window and goes on in the new one', () => {
    const reload = parseQueue({ runId: 'reload-x', steps: [{ step: 'command', window: 'container', id: 'workbench.action.reloadWindow' }] }).steps[0]!;
    expect(reload).toMatchObject({ step: 'command', id: 'workbench.action.reloadWindow' });
    expect(switchesWindow(reload, 'container', {})).toBe(true);
    // Only there: in any other window the queue would not resume after it but run it again.
    for (const window of ['local', undefined]) {
      expect(() => parseQueue({ runId: 'reload-x', steps: [{ step: 'command', window, id: 'workbench.action.reloadWindow' }] })).toThrow('steps.0.window');
    }
    expect(() => parseQueue({ runId: 'reload-x', steps: [{ step: 'command', window: 'container', id: 'workbench.action.quit' }] })).toThrow();
  });

  it('the start without the target is a command a queue can run', () => {
    expect(DEV_COMMAND_IDS).toContain('sbuild.startEditingWithoutTarget');
    expect(parseQueue({ runId: 'm13-x', steps: [{ step: 'command', window: 'local', id: 'sbuild.startEditingWithoutTarget', account: 'dev1' }] }).steps[0]).toMatchObject({
      id: 'sbuild.startEditingWithoutTarget',
    });
  });
});
