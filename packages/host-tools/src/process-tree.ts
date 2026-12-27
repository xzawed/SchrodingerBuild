import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { win32 } from 'node:path';

export interface QuietOptions {
  input?: string;
  timeoutMs: number;
  signal?: AbortSignal;
}

/**
 * How to end a command together with what it started. `docker build` runs the buildx plugin as a child process, and
 * BuildKit goes on with the build while the plugin is there (M13 E12 measurement). Windows ends a killed process
 * alone, so the system `taskkill /T /F` ends the tree while the command is still there to name it. Elsewhere the
 * command runs in a process group of its own (`runQuiet`) and the group gets SIGTERM, which buildx answers by
 * cancelling the build.
 */
export function treeKill(
  platform: NodeJS.Platform,
  pid: number,
  systemRoot: string | undefined,
): { file: string; args: string[] } | { group: number } {
  if (platform !== 'win32') return { group: -pid };
  return { file: win32.join(systemRoot ?? 'C:\\Windows', 'System32', 'taskkill.exe'), args: ['/PID', String(pid), '/T', '/F'] };
}

/** Whether `child` itself has ended. Windows may have given its PID to another process by then. */
const ended = (child: ChildProcess) => child.exitCode !== null || child.signalCode !== null;

/**
 * Ends `child` and what it started. Outside Windows the child must have been started with `detached`; its group is
 * there as long as anything in it. On Windows only the running child leads to the rest: once it has ended this does
 * nothing, and what it started may live on.
 */
export function endTree(child: ChildProcess): void {
  const pid = child.pid;
  if (pid === undefined) {
    child.kill();
    return;
  }
  const how = treeKill(process.platform, pid, process.env.SystemRoot);
  if ('group' in how) {
    try {
      process.kill(how.group, 'SIGTERM');
    } catch {
      child.kill();
    }
    return;
  }
  if (ended(child)) return;
  try {
    const kill = spawn(how.file, how.args, { stdio: 'ignore', windowsHide: true });
    kill.on('error', () => child.kill());
    kill.on('close', (code) => {
      if (code !== 0) child.kill();
    });
  } catch {
    child.kill();
  }
}

/** How long `endTreeNow` waits for `taskkill`. */
const TASKKILL_WAIT_MS = 5_000;

/**
 * `endTree` for a caller that waits no longer, or is about to exit: by force, and done when this returns. It has the
 * same limit on Windows: nothing is left to do by force there once `child` itself has ended.
 */
export function endTreeNow(child: ChildProcess): void {
  const { pid } = child;
  if (pid === undefined) return;
  const how = treeKill(process.platform, pid, process.env.SystemRoot);
  try {
    if ('group' in how) process.kill(how.group, 'SIGKILL');
    else if (!ended(child)) spawnSync(how.file, how.args, { stdio: 'ignore', windowsHide: true, timeout: TASKKILL_WAIT_MS });
  } catch {
    // Nothing of the group is left.
  }
  child.kill('SIGKILL');
}

/**
 * Runs a program whose output nobody reads: it is dropped, and the time limit and the signal end what the program
 * started too. The exit code; -1 when it could not start, ran past `timeoutMs` or was stopped through `signal`.
 */
export function runQuiet(file: string, args: string[], opts: QuietOptions): Promise<number> {
  return new Promise((resolve) => {
    if (opts.signal?.aborted === true) {
      resolve(-1);
      return;
    }
    let settled = false;
    let stopped = false;
    let timer: NodeJS.Timeout | undefined;
    let child: ChildProcess | undefined;
    const stop = () => {
      if (stopped || settled) return;
      stopped = true;
      if (child !== undefined) endTree(child);
    };
    const done = (code: number) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      opts.signal?.removeEventListener('abort', stop);
      resolve(stopped ? -1 : code);
    };
    try {
      // Its own process group outside Windows, so that endTree reaches the plugin as well.
      child = spawn(file, args, { stdio: ['pipe', 'ignore', 'ignore'], windowsHide: true, detached: process.platform !== 'win32' });
    } catch {
      done(-1);
      return;
    }
    child.on('error', () => done(-1));
    child.on('close', (code) => done(typeof code === 'number' ? code : -1));
    child.stdin?.on('error', () => {});
    child.stdin?.end(opts.input);
    timer = setTimeout(stop, opts.timeoutMs);
    opts.signal?.addEventListener('abort', stop, { once: true });
  });
}
