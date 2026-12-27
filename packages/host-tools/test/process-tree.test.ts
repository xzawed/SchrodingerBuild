import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { endTreeNow, runQuiet, treeKill } from '../src/process-tree.js';

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

async function until(cond: () => boolean, ms: number): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 50));
  }
}

/**
 * A command that starts a child of its own, as `docker build` starts the buildx plugin, and writes the child's PID.
 * Detached on Windows, where Node otherwise ends its children when it ends, which docker does not.
 */
const parentArgs = (pidFile: string): string[] => [
  '-e',
  `const { spawn } = require('node:child_process');
const g = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', detached: process.platform === 'win32' });
require('node:fs').writeFileSync(${JSON.stringify(pidFile)}, String(g.pid));
setInterval(() => {}, 1000);`,
];

// The waits inside these tests add up to more than Vitest's 5 s, so a busy PC failed them there.
const TEST_MS = 30_000;

describe('treeKill', () => {
  it('ends the whole tree with the system taskkill on Windows', () => {
    const args = ['/PID', '1234', '/T', '/F'];
    expect(treeKill('win32', 1234, 'D:\\Win')).toEqual({ file: 'D:\\Win\\System32\\taskkill.exe', args });
    expect(treeKill('win32', 1234, undefined)).toEqual({ file: 'C:\\Windows\\System32\\taskkill.exe', args });
  });

  it('signals the process group elsewhere', () => {
    expect(treeKill('linux', 1234, undefined)).toEqual({ group: -1234 });
    expect(treeKill('darwin', 99, 'C:\\Windows')).toEqual({ group: -99 });
  });
});

describe('runQuiet', () => {
  let dir: string;
  let grandchild: number | undefined;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'sbuild-quiet-'));
    grandchild = undefined;
  });
  afterEach(() => {
    if (grandchild !== undefined && alive(grandchild)) process.kill(grandchild);
    rmSync(dir, { recursive: true, force: true });
  });

  it('returns the exit code, with the input on stdin', async () => {
    const count = "let n = 0; process.stdin.on('data', (d) => (n += d.length)).on('end', () => process.exit(n));";
    expect(await runQuiet(process.execPath, ['-e', count], { input: 'abcde', timeoutMs: 30_000 })).toBe(5);
  });

  it('ends what the command started when the signal aborts (M13 E12)', async () => {
    const pidFile = join(dir, 'grandchild.pid');
    const ac = new AbortController();
    const code = runQuiet(process.execPath, parentArgs(pidFile), { timeoutMs: 60_000, signal: ac.signal });
    await until(() => existsSync(pidFile) && readFileSync(pidFile, 'utf8') !== '', 15_000);
    grandchild = Number(readFileSync(pidFile, 'utf8'));
    expect(alive(grandchild)).toBe(true);
    ac.abort();
    expect(await code).toBe(-1);
    await until(() => !alive(grandchild as number), 10_000);
  }, TEST_MS);

  it('ends what the command started at the time limit', async () => {
    const pidFile = join(dir, 'grandchild.pid');
    const code = await runQuiet(process.execPath, parentArgs(pidFile), { timeoutMs: 3_000 });
    expect(code).toBe(-1);
    grandchild = Number(readFileSync(pidFile, 'utf8'));
    await until(() => !alive(grandchild as number), 10_000);
  }, TEST_MS);

  it('endTreeNow ends the tree without waiting for anything after it', async () => {
    const pidFile = join(dir, 'grandchild.pid');
    const child = spawn(process.execPath, parentArgs(pidFile), { stdio: 'ignore', windowsHide: true, detached: process.platform !== 'win32' });
    await until(() => existsSync(pidFile) && readFileSync(pidFile, 'utf8') !== '', 15_000);
    grandchild = Number(readFileSync(pidFile, 'utf8'));
    const gone = new Promise((r) => child.once('exit', r));
    endTreeNow(child);
    await gone;
    await until(() => !alive(grandchild as number), 1_000);
    // Once more for a child that has ended: nothing to end, and no error.
    endTreeNow(child);
  }, TEST_MS);

  it('starts nothing for a signal that has already aborted', async () => {
    const pidFile = join(dir, 'grandchild.pid');
    const ac = new AbortController();
    ac.abort();
    expect(await runQuiet(process.execPath, parentArgs(pidFile), { timeoutMs: 60_000, signal: ac.signal })).toBe(-1);
    await new Promise((r) => setTimeout(r, 1_000));
    expect(existsSync(pidFile)).toBe(false);
  });

  it('returns -1 for a command that cannot start', async () => {
    expect(await runQuiet(join(dir, 'no-such-program'), [], { timeoutMs: 5_000 })).toBe(-1);
  });
});
