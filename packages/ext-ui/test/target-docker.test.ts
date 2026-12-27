import { EventEmitter } from 'node:events';
import * as cp from 'node:child_process';
import { join } from 'node:path';
import { envImageTag } from '@sbuild/targets';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import {
  buildOverlayImage,
  buildTargetEnvImage,
  cloneContainerCount,
  containerGone,
  containerRunning,
  dockerQuiet,
  overlayOnEnv,
  removeCloneContainers,
  removeContainer,
  removeFailedStart,
  runProbe,
} from '../src/docker.js';
import { overlayTag, probeName } from '../src/target-image.js';

// A fake docker: every call is recorded with its stdin, and a script decides its exit code and output. `execFile` is
// docker() (output read), `spawn` is dockerQuiet (output never read).
vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return { ...actual, execFile: vi.fn(), spawn: vi.fn() };
});

// The lookup is not under test: these run on a PC without docker, too.
const DOCKER = '/found/docker';
vi.mock('@sbuild/host-tools', async (importOriginal) => ({ ...(await importOriginal<typeof import('@sbuild/host-tools')>()), programPath: () => DOCKER }));

type Answer = { code: number; stdout?: string } | 'hang';
interface Call {
  via: 'execFile' | 'spawn';
  args: string[];
  input?: string;
  options: Record<string, unknown>;
}

const PROJECT = '5b0d1d6e-4567-49ab-8def-0123456789ab';
const CLONE = '01234567-89ab-4cde-8f01-23456789abcd';
const ENV_ID = `sha256:${'a'.repeat(64)}`;
const OVERLAY_ID = `sha256:${'b'.repeat(64)}`;
const IMAGES_DIR = join(__dirname, '..', '..', '..', 'images');
const DOCKERFILE = 'FROM debian:trixie-slim\nRUN echo CANARY-7a1c\n';
const L = (c: string) => `sha256:${c.repeat(64)}`;

let calls: Call[] = [];
let script: (args: string[]) => Answer = () => ({ code: 0 });

function fakeStdin(call: Call, onEnd: () => void) {
  return {
    on: () => {},
    end: (input?: Buffer | string) => {
      if (input !== undefined) call.input = String(input);
      onEnd();
    },
  };
}

beforeEach(() => {
  calls = [];
  vi.mocked(cp.execFile).mockImplementation(((file: string, args: string[], options: Record<string, unknown>, cb: Function) => {
    expect(file).toBe(DOCKER);
    const call: Call = { via: 'execFile', args, options };
    calls.push(call);
    const child = new EventEmitter() as EventEmitter & Record<string, unknown>;
    child.stdin = fakeStdin(call, () => {
      const answer = script(args);
      setImmediate(() => {
        if (answer === 'hang') cb(Object.assign(new Error('killed'), { killed: true, signal: 'SIGTERM' }), '', '');
        else cb(answer.code === 0 ? null : Object.assign(new Error('exit'), { code: answer.code }), answer.stdout ?? '', '');
      });
    });
    return child;
  }) as never);
  vi.mocked(cp.spawn).mockImplementation(((file: string, args: string[], options: Record<string, unknown>) => {
    expect(file).toBe(DOCKER);
    const call: Call = { via: 'spawn', args, options };
    calls.push(call);
    const child = new EventEmitter() as EventEmitter & Record<string, unknown>;
    // No pid: dockerQuiet then ends it through kill(), and nothing real gets a signal.
    child.kill = () => true;
    child.stdin = fakeStdin(call, () => {
      const answer = script(args);
      if (answer === 'hang') {
        child.kill = () => {
          setImmediate(() => child.emit('close', null, 'SIGTERM'));
          return true;
        };
      } else setImmediate(() => child.emit('close', answer.code, null));
    });
    return child;
  }) as never);
});

afterEach(() => {
  vi.mocked(cp.execFile).mockReset();
  vi.mocked(cp.spawn).mockReset();
});

const is = (args: string[], ...head: string[]) => head.every((h, i) => args[i] === h);

test('an existing env tag is used without docker build', async () => {
  const tag = envImageTag(PROJECT, DOCKERFILE);
  script = (args) => (is(args, 'image', 'inspect') && args.at(-1) === tag ? { code: 0, stdout: `${ENV_ID}\n` } : { code: 1 });
  const r = await buildTargetEnvImage({ projectId: PROJECT, dockerfile: DOCKERFILE, signal: new AbortController().signal });
  expect(r).toEqual({ kind: 'ok', id: ENV_ID, built: false });
  expect(calls.map((c) => c.args[0])).toEqual(['image']);
});

test('a canceled start never gets an env image', async () => {
  const tag = envImageTag(PROJECT, DOCKERFILE);
  const found = (args: string[]): Answer => (is(args, 'image', 'inspect') && args.at(-1) === tag ? { code: 0, stdout: `${ENV_ID}\n` } : { code: 1 });
  const before = new AbortController();
  before.abort();
  script = found;
  expect(await buildTargetEnvImage({ projectId: PROJECT, dockerfile: DOCKERFILE, signal: before.signal })).toEqual({ kind: 'canceled' });
  expect(calls).toEqual([]);
  // Canceled while docker looks for the tag.
  const during = new AbortController();
  script = (args) => {
    during.abort();
    return found(args);
  };
  expect(await buildTargetEnvImage({ projectId: PROJECT, dockerfile: DOCKERFILE, signal: during.signal })).toEqual({ kind: 'canceled' });
  expect(calls.map((c) => c.args[0])).toEqual(['image']);
  // Canceled while docker reads the ID of the image it just built.
  calls = [];
  const after = new AbortController();
  let built = false;
  script = (args) => {
    if (is(args, 'build')) {
      built = true;
      return { code: 0 };
    }
    if (built) after.abort();
    return built ? { code: 0, stdout: `${ENV_ID}\n` } : { code: 1 };
  };
  expect(await buildTargetEnvImage({ projectId: PROJECT, dockerfile: DOCKERFILE, signal: after.signal })).toEqual({ kind: 'canceled' });
  expect(calls.map((c) => c.args[0])).toEqual(['image', 'build', 'image']);
});

test('the build output is never kept', async () => {
  const tag = envImageTag(PROJECT, DOCKERFILE);
  let built = false;
  script = (args) => {
    if (is(args, 'build')) {
      built = true;
      return { code: 0 };
    }
    return built ? { code: 0, stdout: `${ENV_ID}\n` } : { code: 1 };
  };
  const r = await buildTargetEnvImage({
    projectId: PROJECT,
    dockerfile: DOCKERFILE,
    proxy: 'http://proxy.local:3128',
    signal: new AbortController().signal,
  });
  expect(r).toEqual({ kind: 'ok', id: ENV_ID, built: true });
  const build = calls.find((c) => c.args[0] === 'build')!;
  expect(build.via).toBe('spawn');
  expect(build.options.stdio).toEqual(['pipe', 'ignore', 'ignore']);
  expect(build.input).toBe(DOCKERFILE);
  expect(build.args.at(-1)).toBe('-');
  expect(build.args).toContain(tag);
  expect(build.args).toContain('HTTP_PROXY=http://proxy.local:3128');
  // The Dockerfile reaches docker's stdin only.
  for (const c of calls) expect(c.args.join('\n')).not.toContain('CANARY');
  expect(calls.filter((c) => c.via === 'execFile').every((c) => c.input === undefined)).toBe(true);
});

test('cancel and time limit end the build', async () => {
  const controller = new AbortController();
  script = (args) => (is(args, 'build') ? 'hang' : { code: 1 });
  const pending = buildTargetEnvImage({ projectId: PROJECT, dockerfile: DOCKERFILE, signal: controller.signal });
  await vi.waitFor(() => expect(calls.some((c) => c.args[0] === 'build')).toBe(true));
  controller.abort();
  expect(await pending).toEqual({ kind: 'canceled' });

  // dockerQuiet gives -1 when docker ends by its time limit (the signal still live).
  script = (args) => (is(args, 'build') ? { code: -1 } : { code: 1 });
  expect(await buildTargetEnvImage({ projectId: PROJECT, dockerfile: DOCKERFILE, signal: new AbortController().signal })).toEqual({
    kind: 'failed',
  });
  script = (args) => (is(args, 'build') ? { code: 1 } : { code: 1 });
  expect(await buildTargetEnvImage({ projectId: PROJECT, dockerfile: DOCKERFILE, signal: new AbortController().signal })).toEqual({
    kind: 'failed',
  });
  // An aborted signal never starts a build.
  calls = [];
  const aborted = new AbortController();
  aborted.abort();
  expect(await buildTargetEnvImage({ projectId: PROJECT, dockerfile: DOCKERFILE, signal: aborted.signal })).toEqual({ kind: 'canceled' });
  expect(calls.some((c) => c.args[0] === 'build')).toBe(false);
});

test('dockerQuiet keeps the time limit and reads no output', async () => {
  script = () => ({ code: 3 });
  expect(await dockerQuiet(['version'], { timeoutMs: 1234 })).toBe(3);
  expect(calls[0]!.options).toMatchObject({ stdio: ['pipe', 'ignore', 'ignore'], windowsHide: true });
  // The limit is dockerQuiet's own timer, which ends the whole process tree (host-tools' process-tree.test.ts), not spawn's.
  expect(calls[0]!.options).not.toHaveProperty('timeout');
  expect(calls[0]!.options).not.toHaveProperty('signal');
  script = () => 'hang';
  expect(await dockerQuiet(['version'], { timeoutMs: 20 })).toBe(-1);
});

test('whether a container is gone is asked within the limit given, and docker without an answer says neither', async () => {
  script = () => ({ code: 0, stdout: '' });
  expect(await containerGone('c1', 1234)).toBe(true);
  expect(calls[0]!.args).toEqual(['ps', '-a', '-q', '--filter', 'name=^/c1$']);
  expect(calls[0]!.options.timeout).toBe(1234);
  script = () => ({ code: 0, stdout: '0123456789ab\n' });
  expect(await containerGone('c1', 1234)).toBe(false);
  for (const answer of [{ code: 1 }, 'hang'] as const) {
    script = () => answer;
    expect(await containerGone('c1', 1234)).toBeUndefined();
  }
});

// M3-B design 5.12: a clone is trusted only when docker itself said that no container of it is left.
test('the containers of a clone are removed together, and none is left only when docker says so afterwards', async () => {
  const list = ['ps', '-aq', '--filter', `label=io.sbuild.clone=${CLONE}`];
  const run = async (before: Answer, rm: Answer, after: Answer) => {
    calls = [];
    let listed = 0;
    script = (args) => (is(args, 'ps') ? (listed++ === 0 ? before : after) : rm);
    return { result: await removeCloneContainers(CLONE), args: calls.map((c) => c.args) };
  };
  const done: Answer = { code: 0 };
  const two: Answer = { code: 0, stdout: 'aaaaaaaaaaaa\nbbbbbbbbbbbb\n' };

  expect(await run(two, done, done)).toEqual({
    result: { removed: 2, gone: true },
    args: [list, ['rm', '-f', 'aaaaaaaaaaaa', 'bbbbbbbbbbbb'], list],
  });
  expect(await run(done, done, done)).toEqual({ result: { removed: 0, gone: true }, args: [list] });
  // What the removal itself says does not count: only the list after it.
  expect((await run(two, { code: 1 }, done)).result).toEqual({ removed: 2, gone: true });
  expect((await run(two, done, { code: 0, stdout: 'bbbbbbbbbbbb\n' })).result).toEqual({ removed: 2, gone: false });
  for (const silent of [{ code: 1 }, 'hang'] as const) {
    expect((await run(two, done, silent)).result).toEqual({ removed: 2, gone: false });
    expect(await run(silent, done, done)).toEqual({ result: { removed: 0, gone: false }, args: [list] });
  }
});

test('the containers of a clone are counted, running or not, and docker without an answer gives no count', async () => {
  script = () => ({ code: 0, stdout: 'aaaaaaaaaaaa\nbbbbbbbbbbbb\n' });
  expect(await cloneContainerCount(CLONE)).toBe(2);
  expect(calls[0]!.args).toEqual(['ps', '-aq', '--filter', `label=io.sbuild.clone=${CLONE}`]);
  script = () => ({ code: 0, stdout: '' });
  expect(await cloneContainerCount(CLONE)).toBe(0);
  for (const answer of [{ code: 1 }, 'hang'] as const) {
    script = () => answer;
    expect(await cloneContainerCount(CLONE)).toBeUndefined();
  }
});

test('only a running container of this product with exactly the name counts as running', async () => {
  script = () => ({ code: 0, stdout: 'aaaaaaaaaaaa\n' });
  expect(await containerRunning('c1')).toBe(true);
  expect(calls[0]!.args).toEqual(['ps', '-q', '--filter', 'name=^/c1$', '--filter', 'label=io.sbuild=1', '--filter', 'status=running']);
  script = () => ({ code: 0, stdout: '\n' });
  expect(await containerRunning('c1')).toBe(false);
  for (const answer of [{ code: 1 }, 'hang'] as const) {
    script = () => answer;
    expect(await containerRunning('c1')).toBeUndefined();
  }
});

test('a container is removed by name within the limit given, and only exit code 0 says that it was', async () => {
  script = () => ({ code: 0 });
  expect(await removeContainer('c1', 1234)).toBe(true);
  expect(calls[0]!.args).toEqual(['rm', '-f', 'c1']);
  expect(calls[0]!.options.timeout).toBe(1234);
  for (const answer of [{ code: 1 }, 'hang'] as const) {
    script = () => answer;
    expect(await removeContainer('c1')).toBe(false);
  }
  expect(calls.every((c) => Number(c.options.timeout) > 0)).toBe(true);
});

function overlayScript(opts: { tag?: number; build?: Answer; layers?: [string[], string[]] }) {
  return (args: string[]): Answer => {
    if (is(args, 'tag')) return { code: opts.tag ?? 0 };
    if (is(args, 'build')) return opts.build ?? { code: 0 };
    if (is(args, 'image', 'inspect', '--format', '{{json .RootFS.Layers}}')) {
      const [env, overlay] = opts.layers ?? [[L('1'), L('2')], [L('1'), L('2'), L('3')]];
      return { code: 0, stdout: `${JSON.stringify(env)}\n${JSON.stringify(overlay)}\n` };
    }
    if (is(args, 'image', 'inspect', '--format', '{{.Id}}')) return { code: 0, stdout: `${OVERLAY_ID}\n` };
    if (is(args, 'image', 'rm')) return { code: 0 };
    return { code: 1 };
  };
}

function overlayInput(signal = new AbortController().signal) {
  const tag = overlayTag(PROJECT, ENV_ID, 'cpp', 'c'.repeat(64));
  return { tag, projectId: PROJECT, envId: ENV_ID, lang: 'cpp' as const, imagesDir: IMAGES_DIR, signal };
}

test('the overlay build pins the checked image and always unpins', async () => {
  script = overlayScript({});
  const input = overlayInput();
  expect(await buildOverlayImage(input)).toEqual({ kind: 'ok', id: OVERLAY_ID });
  const pin = calls[0]!.args[2]!;
  expect(pin).toMatch(/^sbuild-envpin-5b0d1d6e:[0-9a-f]{16}$/);
  // tag, build, the layer check, the overlay's ID, then the pin goes.
  expect(calls.map((c) => (c.args[0] === 'image' ? c.args.slice(0, 2).join(' ') : c.args[0]))).toEqual([
    'tag',
    'build',
    'image inspect',
    'image inspect',
    'image rm',
  ]);
  expect(calls[0]!.args).toEqual(['tag', ENV_ID, pin]);
  expect(calls[1]!.via).toBe('spawn');
  expect(calls[1]!.args).toContain(`BASE_IMAGE=${pin}`);
  expect(calls[2]!.args.slice(-2)).toEqual([ENV_ID, input.tag]);
  expect(calls.at(-1)!.args).toEqual(['image', 'rm', pin]);

  for (const build of [{ code: 1 }, { code: -1 }] as const) {
    calls = [];
    script = overlayScript({ build });
    expect(await buildOverlayImage(overlayInput())).toEqual({ kind: 'failed' });
    expect(calls.at(-1)!.args).toEqual(['image', 'rm', calls[0]!.args[2]]);
    expect(calls.some((c) => is(c.args, 'image', 'inspect'))).toBe(false);
  }

  calls = [];
  const controller = new AbortController();
  script = overlayScript({ build: 'hang' });
  const pending = buildOverlayImage(overlayInput(controller.signal));
  await vi.waitFor(() => expect(calls.some((c) => c.args[0] === 'build')).toBe(true));
  controller.abort();
  expect(await pending).toEqual({ kind: 'canceled' });
  expect(calls.at(-1)!.args).toEqual(['image', 'rm', calls[0]!.args[2]]);

  // A cancel during the tag builds nothing, and the pin still goes (Grok review).
  calls = [];
  const during = new AbortController();
  const tagging = overlayScript({});
  script = (args) => {
    if (is(args, 'tag')) during.abort();
    return tagging(args);
  };
  expect(await buildOverlayImage(overlayInput(during.signal))).toEqual({ kind: 'canceled' });
  expect(calls.map((c) => c.args[0])).toEqual(['tag', 'image']);
  expect(calls.at(-1)!.args).toEqual(['image', 'rm', calls[0]!.args[2]]);

  // A failed tag builds nothing and has no pin to remove.
  calls = [];
  script = overlayScript({ tag: 1 });
  expect(await buildOverlayImage(overlayInput())).toEqual({ kind: 'failed' });
  expect(calls.map((c) => c.args[0])).toEqual(['tag']);
});

test('an overlay not on the checked layers fails', async () => {
  const env = [L('1'), L('2')];
  const cases: Array<[string[], boolean]> = [
    [[L('1'), L('2'), L('3')], true],
    [[L('1'), L('2'), L('3'), L('4')], true],
    [[L('1')], false],
    [[L('1'), L('2')], false],
    [[L('1'), L('9'), L('3')], false],
    [[L('9'), L('2'), L('3')], false],
  ];
  for (const [overlay, ok] of cases) {
    script = overlayScript({ layers: [env, overlay] });
    expect(await overlayOnEnv({ envId: ENV_ID, overlay: 'sbuild-devenv-5b0d1d6e:aaaaaaaaaaaa' })).toBe(ok);
  }
  script = () => ({ code: 1 });
  expect(await overlayOnEnv({ envId: ENV_ID, overlay: 'sbuild-devenv-5b0d1d6e:aaaaaaaaaaaa' })).toBe(false);
  script = () => ({ code: 0, stdout: `${JSON.stringify(env)}\n` });
  expect(await overlayOnEnv({ envId: ENV_ID, overlay: 'sbuild-devenv-5b0d1d6e:aaaaaaaaaaaa' })).toBe(false);
  script = () => ({ code: 0, stdout: `${JSON.stringify(env)}\n["x"]\n` });
  expect(await overlayOnEnv({ envId: ENV_ID, overlay: 'sbuild-devenv-5b0d1d6e:aaaaaaaaaaaa' })).toBe(false);

  // After a build, an overlay off the checked layers loses its tag too, so no later start uses it.
  calls = [];
  script = overlayScript({ layers: [env, [L('9'), L('2'), L('3')]] });
  const input = overlayInput();
  expect(await buildOverlayImage(input)).toEqual({ kind: 'failed' });
  const rms = calls.filter((c) => is(c.args, 'image', 'rm')).map((c) => c.args[2]);
  expect(rms).toEqual([input.tag, calls[0]!.args[2]]);
});

test('a layerless env image has an empty layer list', async () => {
  // docker gives `null`, not [], for an image with no layers (FROM scratch). Its overlay is on it, so the start goes on
  // to the probe, which says no-shell.
  const target = { envId: ENV_ID, overlay: 'sbuild-devenv-5b0d1d6e:aaaaaaaaaaaa' };
  script = () => ({ code: 0, stdout: `null\n${JSON.stringify([L('3')])}\n` });
  expect(await overlayOnEnv(target)).toBe(true);
  script = () => ({ code: 0, stdout: 'null\nnull\n' });
  expect(await overlayOnEnv(target)).toBe(false);
  script = () => ({ code: 0, stdout: `${JSON.stringify([L('1')])}\nnull\n` });
  expect(await overlayOnEnv(target)).toBe(false);
  script = () => ({ code: 0, stdout: 'null\n{}\n' });
  expect(await overlayOnEnv(target)).toBe(false);
});

test('the probe gets its paths on stdin and a late probe is removed by name', async () => {
  const name = probeName(CLONE);
  const base = { name, image: OVERLAY_ID, projectId: PROJECT, seccompProfile: 'C:\\ext\\seccomp.json' };
  script = () => ({ code: 0, stdout: 'glibc 2.41\nhidden 1\ndone\n' });
  expect(await runProbe({ ...base, paths: ['/cache/a', '/cache/b'] })).toEqual({ kind: 'stop', codes: ['hidden:1'] });
  expect(calls[0]!.input).toBe('/cache/a\n/cache/b\n');
  expect(calls[0]!.args.join('\n')).not.toContain('/cache/a');
  // docker's own limit is a backstop past the probe's.
  expect(calls[0]!.options.timeout).toBe(90_000);

  calls = [];
  script = (args) => (is(args, 'run') ? 'hang' : { code: 0 });
  expect(await runProbe({ ...base, paths: [] })).toEqual({ kind: 'failed' });
  expect(calls.map((c) => c.args)).toEqual([expect.arrayContaining(['run']), ['rm', '-f', name]]);

  for (const bad of [['relative'], ['/cache/a\n/etc'], ['/root']]) {
    await expect(runProbe({ ...base, paths: bad })).rejects.toThrow(TypeError);
  }
});

test('a probe past its limit is removed by name even when docker exits with a code', async () => {
  const name = probeName(CLONE);
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    // The client stays until the container is gone, then exits with a number (Grok review: POSIX signal proxying, or
    // Windows' TerminateProcess exit code), never -1.
    let finishRun: (() => void) | undefined;
    vi.mocked(cp.execFile).mockImplementation(((_cmd: string, args: string[], options: Record<string, unknown>, cb: Function) => {
      const call: Call = { via: 'execFile', args, options };
      calls.push(call);
      const child = new EventEmitter() as EventEmitter & Record<string, unknown>;
      child.stdin = fakeStdin(call, () => {
        if (is(args, 'run')) finishRun = () => cb(Object.assign(new Error('exit'), { code: 137 }), 'glibc 2.41\n', '');
        else {
          if (is(args, 'rm', '-f')) finishRun?.();
          setImmediate(() => cb(null, '', ''));
        }
      });
      return child;
    }) as never);
    calls = [];
    const pending = runProbe({ name, image: OVERLAY_ID, projectId: PROJECT, seccompProfile: 'C:\\ext\\seccomp.json', paths: ['/cache/a'] });
    await vi.advanceTimersByTimeAsync(59_999);
    expect(calls.map((c) => c.args[0])).toEqual(['run']);
    await vi.advanceTimersByTimeAsync(1);
    expect(await pending).toEqual({ kind: 'failed' });
    expect(calls.slice(1).map((c) => c.args)).toEqual([
      ['rm', '-f', name],
      ['rm', '-f', name],
    ]);
  } finally {
    vi.useRealTimers();
  }

});

test('a failed start removes only the container with its own start label, never one of the same name', async () => {
  const start = 'fedcba98-7654-4321-8fed-cba987654321';
  script = (args) => (args[0] === 'ps' ? { code: 0, stdout: 'aaaa\n' } : { code: 0 });
  expect(await removeFailedStart(start)).toBe('removed');
  expect(calls.map((c) => c.args)).toEqual([
    ['ps', '-aq', '--filter', `label=io.sbuild.start=${start}`],
    ['rm', '-f', 'aaaa'],
  ]);

  calls = [];
  script = () => ({ code: 0, stdout: '' });
  expect(await removeFailedStart(start)).toBe('none');
  expect(calls.map((c) => c.args[0])).toEqual(['ps']);

  for (const failing of ['ps', 'rm']) {
    script = (args) => (args[0] === failing ? { code: 1 } : { code: 0, stdout: 'aaaa\n' });
    expect(await removeFailedStart(start), failing).toBe('failed');
  }
});
