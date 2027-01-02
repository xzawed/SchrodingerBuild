import { EventEmitter } from 'node:events';
import * as cp from 'node:child_process';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { imageArchitecture, imagePlatform } from '../src/docker.js';

// M15 design 5.1: the editor volumes are chosen by the architecture of the very image that runs, so its ID and its
// architecture come from one answer of docker, and anything unreadable is undefined, never a guess.
vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return { ...actual, execFile: vi.fn() };
});

// The lookup is not under test: these run on a PC without docker, too.
vi.mock('@sbuild/host-tools', async (importOriginal) => ({ ...(await importOriginal<typeof import('@sbuild/host-tools')>()), programPath: () => '/found/docker' }));

const ID = `sha256:${'a'.repeat(64)}`;
const OTHER = `sha256:${'b'.repeat(64)}`;
const FORMAT = ['image', 'inspect', '--format', '{{.Id}} {{.Architecture}}'];

let calls: string[][] = [];
let script: (args: string[]) => { code: number; stdout?: string } = () => ({ code: 1 });

beforeEach(() => {
  calls = [];
  vi.mocked(cp.execFile).mockImplementation(((_file: string, args: string[], _options: unknown, cb: Function) => {
    calls.push(args);
    const answer = script(args);
    setImmediate(() => cb(answer.code === 0 ? null : Object.assign(new Error('exit'), { code: answer.code }), answer.stdout ?? '', ''));
    return Object.assign(new EventEmitter(), { stdin: { on: () => {}, end: () => {} } });
  }) as never);
});

afterEach(() => {
  vi.mocked(cp.execFile).mockReset();
});

test.each(['amd64', 'arm64'])('the ID and the architecture (%s) come from one inspect of the image', async (arch) => {
  script = () => ({ code: 0, stdout: `${ID} ${arch}\n` });
  expect(await imagePlatform('sbuild-dev-go:0.2.15')).toEqual({ id: ID, arch });
  expect(calls).toEqual([[...FORMAT, 'sbuild-dev-go:0.2.15']]);
});

test('an image ID is inspected as it is', async () => {
  script = () => ({ code: 0, stdout: `${ID} arm64\n` });
  expect(await imagePlatform(ID)).toEqual({ id: ID, arch: 'arm64' });
  expect(calls).toEqual([[...FORMAT, ID]]);
});

test('docker failing, or an answer that is not an ID and an architecture, is undefined', async () => {
  script = () => ({ code: 1, stdout: `${ID} arm64\n` });
  expect(await imagePlatform(ID)).toBeUndefined();
  for (const stdout of ['', '\n', ID, `${ID} `, ' arm64', `${ID} ARM64`, `${ID} arm64,x`, `${ID} ../a`, `${ID} arm64 v8`, 'sbuild-dev-go arm64', `${ID} arm64\n${OTHER} amd64`]) {
    script = () => ({ code: 0, stdout });
    expect(await imagePlatform(ID), JSON.stringify(stdout)).toBeUndefined();
  }
});

test('what is neither a reference nor an ID never reaches docker', async () => {
  for (const bad of ['', '--help', 'a b', 'x;y']) await expect(imagePlatform(bad), bad).rejects.toThrow(TypeError);
  expect(calls).toEqual([]);
});

test('a container\'s architecture is its image\'s: the image ID first, then that ID only', async () => {
  script = (args) => (args[0] === 'inspect' ? { code: 0, stdout: `${ID}\n` } : { code: 0, stdout: `${ID} arm64\n` });
  expect(await imageArchitecture('sbuild-0123456789ab')).toBe('arm64');
  // `docker image inspect` does not find a container name: with it arm64 would look unknown and lose rust-analyzer.
  expect(calls).toEqual([['inspect', '--format', '{{.Image}}', 'sbuild-0123456789ab'], [...FORMAT, ID]]);
});

test('a container docker cannot read has no architecture', async () => {
  script = () => ({ code: 1 });
  expect(await imageArchitecture('sbuild-0123456789ab')).toBeUndefined();
  script = (args) => (args[0] === 'inspect' ? { code: 0, stdout: 'not-an-id\n' } : { code: 0, stdout: `${ID} arm64\n` });
  expect(await imageArchitecture('sbuild-0123456789ab')).toBeUndefined();
  expect(calls.filter((args) => args[0] === 'image')).toEqual([]);
  script = (args) => (args[0] === 'inspect' ? { code: 0, stdout: `${ID}\n` } : { code: 1 });
  expect(await imageArchitecture('sbuild-0123456789ab')).toBeUndefined();
});
