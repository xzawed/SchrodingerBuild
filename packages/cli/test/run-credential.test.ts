import { EventEmitter } from 'node:events';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { signalInterrupts } from '../src/job.js';
import { expiryWarner } from '../src/run-access.js';
import { runCommand, type RunParams } from '../src/run-command.js';
import type { Prompter } from '../src/session.js';
import { countingPrompter, errAtFirstQuestion, everyKey, everyText, harness, makeBundle, SERVER, type Harness } from './command-fixtures.js';
import { newKeys, OTHER_PROJECT, PROJECT, until, useTempDirs, win32 } from './helper-fixtures.js';
import { findSecrets } from './secret-search.js';

const tempDir = useTempDirs();
const SECRET = `sbdc_${'aB3_-'.repeat(8)}xyz`;
const DAY_MS = 86_400_000;
const STATUS = 'GET /deploy-credentials/current';
const REDEEM = 'POST /deploy-credentials/current/redeem';

const stdin = (text = SECRET): Prompter => ({
  line: () => Promise.reject(new Error('a login question')),
  secret: async () => text,
  close: () => undefined,
});

interface Run {
  h: Harness;
  signals: EventEmitter;
  start: (extra?: Partial<RunParams>) => Promise<number>;
  bundlePath: string;
}

async function setup(): Promise<Run> {
  const keys = newKeys([1, 2]);
  const h = await harness(keys, tempDir);
  h.server.credential = { secret: SECRET, projectId: PROJECT, expiresAt: h.clock.now() + 90 * DAY_MS, state: 'live' };
  h.deps.prompter = stdin();
  const signals = new EventEmitter();
  h.deps.interrupts = signalInterrupts(signals);
  const bundlePath = await makeBundle(tempDir, keys);
  const start = async (extra: Partial<RunParams> = {}) =>
    runCommand(
      {
        bundlePath,
        cwd: await tempDir(),
        server: SERVER,
        publish: [],
        env: {},
        fileEnv: {},
        networks: [],
        dataVolumes: [],
        args: [],
        rebuildEnv: false,
        credential: { kind: 'stdin' },
        ...extra,
      },
      h.deps,
    );
  return { h, signals, start, bundlePath };
}

const helperText = (h: Harness) => h.docker.helperInput.map((c) => c.toString('latin1')).join('');
const released = (h: Harness) => until(() => expect(helperText(h)).toContain('release\n'));
const appExits = (h: Harness, code: number) => {
  h.docker.onApp = async () => {
    await released(h);
    return code;
  };
};
/** What the second signal says. */
const FORCED = '바로 끝냅니다.';
const epipe = () => Object.assign(new Error('write EPIPE'), { code: 'EPIPE' });

afterEach(() => {
  delete process.env.SBUILD_SERVER;
});

describe('sbuild run with a deploy credential', () => {
  test('a credential run asks nothing, redeems once and never calls login or build-tokens', async () => {
    const { h, start } = await setup();
    const result = start();
    await released(h);
    await h.clock.advance(60_000);
    expect(h.server.calls).toEqual([STATUS, REDEEM, STATUS, STATUS]);
    await h.docker.run(['stop', '-t', '10', h.docker.containers.get('app')!.name]);
    expect(await result).toBe(1);
    expect(h.server.calls).toEqual([STATUS, REDEEM, STATUS, STATUS]);
  });

  test('the address of the server is on stderr before the credential is asked for', async () => {
    const { h, start } = await setup();
    const seen = errAtFirstQuestion(h);
    appExits(h, 0);

    expect(await start({ server: 'https://SBUILD.example.test/' })).toBe(0);

    expect(seen()).toBe(`서버: ${SERVER}\n`);
  });

  test('a credential file is read the same way, and refused on Windows', async () => {
    const { h, start } = await setup();
    const { prompter, asked } = countingPrompter();
    h.deps.prompter = prompter;
    appExits(h, 0);
    const cwd = await tempDir();
    await writeFile(join(cwd, 'cred'), `${SECRET}\n`, { mode: 0o600 });

    const code = await start({ cwd, credential: { kind: 'file', path: 'cred' } });

    expect(asked()).toBe(0);
    expect(code).toBe(win32 ? 2 : 0);
    expect(h.server.calls).toEqual(win32 ? [] : [STATUS, REDEEM]);
    expect(h.err()).toMatch(/^서버: https:\/\/sbuild\.example\.test\n/);
  });

  test('the secret is in no docker argument, no helper frame, no output line', async () => {
    const { h, start } = await setup();
    const result = start();
    await released(h);
    h.server.credential!.state = 'revoked';
    await h.clock.advance(30_000);
    expect(await result).toBe(3);
    expect(findSecrets([Buffer.from(SECRET), Buffer.from(SECRET.slice('sbdc_'.length))], everyText(h))).toEqual([]);
    expect(findSecrets(everyKey(h.server.keys), everyText(h))).toEqual(['helper stdin: bytes']);
  });

  test('a redeem that answers for another project starts nothing, and its keys are zeroed', async () => {
    const { h, start } = await setup();
    h.server.credential!.redeemedProjectId = OTHER_PROJECT;

    expect(await start()).toBe(1);

    expect(h.server.calls).toEqual([STATUS, REDEEM]);
    expect(h.server.handedOut).toHaveLength(2);
    expect(h.server.handedOut.every((k) => k.every((b) => b === 0))).toBe(true);
    expect(h.docker.calls.filter((c) => c.startsWith('spawn') || c.startsWith('volume create'))).toEqual([]);
  });

  test('the artifact key buffers are zeroed after the frame is written', async () => {
    const { h, start } = await setup();
    let atApp: boolean[] = [];
    h.docker.onApp = async () => {
      atApp = h.server.handedOut.map((b) => b.every((x) => x === 0));
      await released(h);
      return 0;
    };
    expect(await start()).toBe(0);
    expect(atApp).toEqual([true, true]);
  });

  test('keys that arrive after a stop are zeroed too', async () => {
    const { h, signals, start } = await setup();
    let answer!: () => void;
    const held = new Promise<void>((r) => (answer = r));
    h.server.onCall = (call) => (call === REDEEM ? held : undefined);
    const result = start();
    await until(() => expect(h.server.calls).toContain(REDEEM));
    signals.emit('SIGTERM');
    expect(await result).toBe(130);
    answer();
    await until(() => expect(h.server.handedOut).toHaveLength(2));
    await until(() => expect(h.server.handedOut.every((b) => b.every((x) => x === 0))).toBe(true));
    expect(h.docker.calls).not.toContain('spawn helper');
  });

  test('a credential of another project exits 2 and redeems nothing', async () => {
    const { h, start } = await setup();
    h.server.credential!.projectId = OTHER_PROJECT;
    expect(await start()).toBe(2);
    expect(h.server.calls).toEqual([STATUS]);
    expect(h.docker.calls).toEqual(['volume ls']);
  });

  interface Row {
    before?: (r: Run) => void | Promise<void>;
    during?: (r: Run) => void | Promise<void>;
    extra?: Partial<RunParams>;
  }
  const app = (code: number): Row => ({ before: ({ h }) => appExits(h, code) });
  const at = (state: NonNullable<Harness['server']['credential']>['state']): Row => ({
    before: ({ h }) => void (h.server.credential!.state = state),
  });
  const signal = (name: string): Row => ({ during: ({ signals }) => void signals.emit(name) });

  test.each<[string, number, Row]>([
    ['the app exits 0', 0, app(0)],
    ['the app exits 2', 1, app(2)],
    ['the app exits 3', 1, app(3)],
    ['the app exits 143 on its own', 1, app(143)],
    ['revoked while running', 3, { during: ({ h }) => ((h.server.credential!.state = 'revoked'), h.clock.advance(30_000)) }],
    ['expired while running', 3, { before: ({ h }) => void (h.server.credential!.expiresAt = h.clock.now() + 45_000), during: ({ h }) => h.clock.advance(45_000) }],
    ['unknown to the server at start', 3, { before: ({ h }) => void (h.server.credential = undefined) }],
    ['revoked at start', 3, at('revoked')],
    ['expired at start', 3, at('expired')],
    ['revoked between the status and the redeem', 3, { before: ({ h }) => void (h.server.onCall = (c) => void (c === REDEEM && (h.server.credential!.state = 'revoked'))) }],
    [
      'unreachable for 270 s',
      4,
      {
        during: async ({ h }) => {
          h.server.credential!.state = 'down';
          await h.clock.advance(269_000);
          expect(h.docker.calls).not.toContain('stop sbuild-app');
          await h.clock.advance(1_000);
        },
      },
    ],
    ['unreachable at start', 4, at('down')],
    ['503 at start', 4, at(503)],
    ['429 at start', 4, at(429)],
    ['a server URL that is not https', 2, { extra: { server: 'http://sbuild.example.test' } }],
    ['a malformed secret', 2, { before: ({ h }) => void (h.deps.prompter = stdin('nope')) }],
    ['stdout already closed at start', 1, { before: ({ h }) => void (h.deps.outputFailed = () => true) }],
    ['SIGINT', 130, signal('SIGINT')],
    ['SIGTERM', 130, signal('SIGTERM')],
    ['stdout closed', 1, { during: ({ h }) => void h.deps.stdout.emit('error', epipe()) }],
    [
      'a bundle that was tampered with',
      2,
      {
        before: async ({ bundlePath }) => {
          const bytes = await readFile(bundlePath);
          bytes[bytes.length - 1]! ^= 1;
          await writeFile(bundlePath, bytes);
        },
      },
    ],
    ['a bundle whose key version is gone', 2, { before: ({ h }) => void (h.server.credential!.versions = [1]) }],
    ['docker fails', 1, { before: ({ h }) => void (h.docker.volumeCreateFails = true) }],
  ])('%s exits %i', async (_label, code, row) => {
    const r = await setup();
    const { h } = r;
    await row.before?.(r);
    const result = r.start(row.extra);
    if (row.during) {
      await released(h);
      await row.during(r);
    }

    expect(await result).toBe(code);

    // Every end stops what runs and removes the volume.
    const calls = h.docker.calls;
    if (calls.includes('volume create sbuild-run') && !h.docker.volumeCreateFails) expect(calls.at(-1)).toBe('volume rm sbuild-run');
    if (row.during) {
      expect(calls).toContain('stop sbuild-app');
      expect(h.docker.containers.get('app')!.lines).toContain('stop');
    }
    expect(h.server.calls.some((c) => c.includes('/auth/') || c.includes('build-tokens'))).toBe(false);
  });

  test('revoked first and then two Ctrl+C presses exits 3', async () => {
    const { h, signals, start } = await setup();
    h.docker.stopHangs = true;
    h.docker.onApp = () => new Promise<number>(() => {});
    const result = start();
    await released(h);
    h.server.credential!.state = 'revoked';
    await h.clock.advance(30_000);
    signals.emit('SIGINT');
    signals.emit('SIGINT');
    expect(await result).toBe(3);
    expect(h.err()).toContain(FORCED);
  });

  test.each([
    [0, 1, 0],
    [2, 1, 1],
    // The second signal skips the rest of the cleanup; what the app did is still known.
    [0, 2, 0],
    [2, 2, 1],
  ])('the app exits %i and then %i SIGTERM arrive during cleanup: %i', async (appCode, times, code) => {
    const { h, signals, start } = await setup();
    appExits(h, appCode);
    const run = h.docker.run.bind(h.docker);
    h.docker.run = async (args, input) => {
      if (args[0] === 'volume' && args[1] === 'rm') for (let i = 0; i < times; i++) signals.emit('SIGTERM');
      return run(args, input);
    };
    expect(await start()).toBe(code);
    expect(h.err()).toContain('중단합니다.');
    expect(h.err().includes(FORCED)).toBe(times === 2);
  });

  test('an expiry is counted from the start of the status request, not from its answer', async () => {
    const { h, start } = await setup();
    h.server.credential!.expiresAt = h.clock.now() + 60_000;
    let answer!: () => void;
    const held = new Promise<void>((r) => (answer = r));
    // The server measures the time left, then its answer takes 9 seconds.
    const client = h.deps.client;
    h.deps.client = (server) => {
      const c = client(server);
      const status = c.deployCredentialStatus.bind(c);
      let first = true;
      c.deployCredentialStatus = async (secret) => {
        const s = await status(secret);
        if (first) {
          first = false;
          await held;
        }
        return s;
      };
      return c;
    };
    const result = start();
    await until(() => expect(h.server.calls).toEqual([STATUS]));
    h.clock.t += 9_000;
    answer();
    await released(h);
    // Later checks fail, so only the first answer says when the credential ends.
    h.server.credential!.state = 'down';
    await h.clock.advance(50_000);
    expect(h.docker.calls).not.toContain('stop sbuild-app');
    await h.clock.advance(1_000);
    expect(await result).toBe(3);
  });

  test('a bundle of a rotated key version is told and still exits as the app does', async () => {
    const { h, start } = await setup();
    h.server.activeVersion = 1;
    appExits(h, 0);
    expect(await start()).toBe(0);
    expect(h.err()).toContain('이 봉인 파일의 키 판은 교체된 옛 판입니다.');
  });

  test("the app's own code is written to stderr when it is mapped to 1", async () => {
    const failed = await setup();
    appExits(failed.h, 3);
    await failed.start();
    expect(failed.h.err()).toContain('앱이 끝났습니다(종료 코드 3).');
    const ok = await setup();
    appExits(ok.h, 0);
    await ok.start();
    expect(ok.h.err()).not.toContain('종료 코드');
  });

  test('each end of the credential says why', async () => {
    for (const [state, wait, text] of [
      ['revoked', 30_000, '(폐기)'],
      ['expired', 30_000, '(만료)'],
      ['down', 270_000, '(서버 연락 두절)'],
    ] as const) {
      const { h, start } = await setup();
      const result = start();
      await released(h);
      h.server.credential!.state = state;
      await h.clock.advance(wait);
      await result;
      expect(h.err()).toContain(`배포 자격 증명이 끝나 앱을 멈춥니다${text}.`);
      expect(h.err()).not.toContain('로그인 세션');
    }
  });

  test('the expiry notice comes at start and once a day from 14 days on', async () => {
    const at15 = await setup();
    at15.h.server.credential!.expiresAt = at15.h.clock.now() + 15 * DAY_MS;
    appExits(at15.h, 0);
    await at15.start();
    expect(at15.h.err()).not.toContain('만료됩니다');

    const at14 = await setup();
    at14.h.server.credential!.expiresAt = at14.h.clock.now() + 14 * DAY_MS;
    appExits(at14.h, 0);
    await at14.start();
    // Before the first check.
    expect(at14.h.server.calls).toEqual([STATUS, REDEEM]);
    expect(at14.h.err().match(/배포 자격 증명이 14일 안에 만료됩니다\. 새로 만들어 바꾸세요\./g)).toHaveLength(1);

    // The checks of a run that stays up bring the next notice.
    const day = await setup();
    day.h.server.credential!.expiresAt = day.h.clock.now() + 14 * DAY_MS;
    const running = day.start();
    await released(day.h);
    const told = () => [...day.h.err().matchAll(/(\d+)일 안에/g)].map((m) => m[1]);
    expect(told()).toEqual(['14']);
    // One check a day later is enough; every one in between would take thousands of steps.
    day.h.clock.t += DAY_MS - 60_000;
    await day.h.clock.advance(60_000);
    expect(told()).toEqual(['14', '13']);
    day.signals.emit('SIGTERM');
    expect(await running).toBe(130);

    let now = 0;
    const lines: string[] = [];
    const warn = expiryWarner(() => now, (text) => lines.push(text));
    const end = 15 * DAY_MS;
    const tell = (t: number) => {
      now = t;
      warn({ expiresAt: 'x', expiresInSec: Math.floor((end - now) / 1000) });
    };
    tell(0);
    expect(lines).toEqual([]);
    tell(DAY_MS);
    tell(DAY_MS + 30_000);
    tell(2 * DAY_MS - 30_000);
    expect(lines).toHaveLength(1);
    tell(2 * DAY_MS);
    expect(lines.map((l) => /(\d+)일 안에/.exec(l)![1])).toEqual(['14', '13']);
    tell(end - 60_000);
    expect(lines.at(-1)).toContain('1일 안에');
    expect(lines.every((l) => l.endsWith('\n'))).toBe(true);
  });
});

// A6: a run with a login ends as it did.
test("with a login the app's exit code 3 passes through, a closed output exits 130 and a dead server exits 3", async () => {
  const login = async () => {
    const r = await setup();
    const lines = ['dev@test.local', '123456'];
    r.h.deps.prompter = { line: async () => lines.shift()!, secret: async () => 'pw', close: () => undefined };
    return { h: r.h, start: () => r.start({ credential: undefined }) };
  };
  const own = await login();
  appExits(own.h, 3);
  expect(await own.start()).toBe(3);
  expect(own.h.err()).not.toContain('종료 코드');

  const closed = await login();
  const closing = closed.start();
  await released(closed.h);
  closed.h.deps.stdout.emit('error', epipe());
  expect(await closing).toBe(130);

  const dead = await login();
  const dying = dead.start();
  await released(dead.h);
  dead.h.server.down = true;
  await dead.h.clock.advance(270_000);
  expect(await dying).toBe(3);
  expect(dead.h.err()).toContain('로그인 세션이 끝나 작업을 멈춥니다(서버 연락 두절).');
});
