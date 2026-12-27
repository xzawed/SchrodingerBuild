import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { buildDevImage, pullImage } from '../src/docker.js';

// The cancel of an editing start while its image is built or pulled, with real processes. Node stands in for docker: a
// script that NODE_OPTIONS loads first plays docker's part and never returns, so node does not look for a file `build`.
vi.mock('@sbuild/host-tools', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@sbuild/host-tools')>()),
  programPath: () => process.execPath,
}));

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

let dir: string;
let pidFile: string;
let plugin: number | undefined;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'sbuild-image-cancel-')).replaceAll('\\', '/');
  pidFile = `${dir}/plugin.pid`;
  plugin = undefined;
  // Like docker with buildx: a child that writes to the same output and does not end with its parent (which on Windows
  // needs `detached`, or Node ends it), one step on stderr, then a wait without an end.
  writeFileSync(
    `${dir}/docker.cjs`,
    `const child = require('node:child_process').spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
  stdio: ['ignore', 'inherit', 'inherit'],
  detached: process.platform === 'win32',
  env: { ...process.env, NODE_OPTIONS: '' },
});
const fs = require('node:fs');
fs.writeSync(2, '#5 [1/3] FROM docker.io/x\\n');
fs.writeFileSync(${JSON.stringify(pidFile)}, String(child.pid));
Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
`,
  );
  vi.stubEnv('NODE_OPTIONS', `--require "${dir}/docker.cjs"`);
});

afterEach(() => {
  vi.unstubAllEnvs();
  if (plugin !== undefined && alive(plugin)) process.kill(plugin);
  rmSync(dir, { recursive: true, force: true });
});

/** Cancels once docker and its child run and `ready` holds, then expects the child to end. */
async function cancelWhenRunning(run: (signal: AbortSignal) => Promise<unknown>, ready: () => boolean = () => true): Promise<unknown> {
  const aborter = new AbortController();
  const result = run(aborter.signal);
  await vi.waitFor(() => expect(existsSync(pidFile) && readFileSync(pidFile, 'utf8') !== '' && ready()).toBe(true), { timeout: 15_000, interval: 50 });
  plugin = Number(readFileSync(pidFile, 'utf8'));
  expect(alive(plugin)).toBe(true);
  aborter.abort();
  const settled = await result;
  await vi.waitFor(() => expect(alive(plugin!)).toBe(false), { timeout: 10_000, interval: 50 });
  return settled;
}

test('a cancel ends the build of a built-in image with what docker started; its steps come while it runs', async () => {
  const steps: string[] = [];
  const build = (signal: AbortSignal) => buildDevImage('sbuild-dev-go:0.0.1', dir, 'go', (step) => steps.push(step), signal);
  expect(await cancelWhenRunning(build, () => steps.length > 0)).toEqual({ ok: false, canceled: true });
  expect(steps).toEqual(['1/3']);
});

test('a cancel ends the pull of a custom image with what docker started', async () => {
  expect(await cancelWhenRunning((signal) => pullImage('registry.example/team/dev:1', signal))).toBe('canceled');
});

test('a start canceled before its image step starts neither', async () => {
  const signal = AbortSignal.abort();
  expect(await buildDevImage('sbuild-dev-go:0.0.1', dir, 'go', () => {}, signal)).toEqual({ ok: false, canceled: true });
  expect(await pullImage('registry.example/team/dev:1', signal)).toBe('canceled');
  await new Promise((r) => setTimeout(r, 1_000));
  expect(existsSync(pidFile)).toBe(false);
});
