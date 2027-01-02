import { spawn } from 'node:child_process';
import { getEventListeners } from 'node:events';
import { closeSync, existsSync, fstatSync, readdirSync, readFileSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { assertBindSource, BindSourceError, createDockerPort, DockerUnavailableError } from '../src/docker.js';
import { openUnnamed } from '../src/unnamed-file.js';
import { until, useTempDirs, win32 } from './helper-fixtures.js';

const tempDir = useTempDirs();

// node stands in for the docker binary, so the port is tested without docker.
const port = createDockerPort(process.execPath);

test('run captures stdout and stderr apart, passes its input and returns the exit code', async () => {
  expect(await port.run(['-e', 'process.stdin.pipe(process.stdout)'], 'hello')).toEqual({ code: 0, stdout: 'hello', stderr: '' });
  expect(await port.run(['-e', 'process.stderr.write("e".repeat(1e6)); process.stdout.write("kept"); process.exit(3)'])).toMatchObject({
    code: 3,
    stdout: 'kept',
  });
});

test('run with a screen shows both streams as they arrive and still captures them', async () => {
  const screen = new PassThrough();
  let shown = '';
  screen.on('data', (d: Buffer) => (shown += d.toString()));
  // The child writes, then waits until the test creates `go`, so the output is seen before the exit.
  const go = join(await tempDir(), 'go');
  const script = 'const f = process.argv[1]; process.stdout.write("out\\n"); process.stderr.write("err\\n"); setInterval(() => require("fs").existsSync(f) && process.exit(0), 20); setTimeout(() => process.exit(1), 10000);';
  let done = false;
  const result = port.run(['-e', script, go], undefined, screen).finally(() => (done = true));

  // Starting node alone can take longer than the default second on a busy PC.
  await vi.waitFor(() => expect(shown).toContain('err\n'), { timeout: 8_000 });
  expect(shown).toContain('out\n');
  expect(done).toBe(false);
  await writeFile(go, '');

  expect(await result).toMatchObject({ code: 0, stdout: 'out\n', stderr: 'err\n' });
});

test.skipIf(win32)('a process killed by a signal exits 128 plus the signal number', async () => {
  expect((await port.run(['-e', 'process.kill(process.pid, "SIGTERM")'])).code).toBe(143);
  expect((await port.run(['-e', 'process.kill(process.pid, "SIGKILL")'])).code).toBe(137);
});

test('spawn pipes stdin and stdout and resolves the exit code', async () => {
  const p = port.spawn(['-e', 'process.stdin.on("data", (d) => process.stdout.write(d)); process.stdin.on("end", () => process.exit(5))']);
  let out = '';
  p.stdout.on('data', (d: Buffer) => (out += d.toString()));
  p.stdin.end('ping\n');

  expect(await p.exit).toBe(5);
  expect(out).toBe('ping\n');
});

// docker opens /dev/fd/3 itself, so the descriptor must be a file it can open again: a pipe of Node's is a socket, which it cannot.
test.skipIf(win32)('spawn hands an env file to the client as descriptor 3, and nowhere else', async () => {
  const script = 'const { readFileSync, readdirSync } = require("fs"); process.stdout.write(JSON.stringify([readFileSync("/dev/fd/3", "utf8"), process.argv, process.env]))';
  const read = async (envFile?: string) => {
    const p = port.spawn(['-e', script], envFile);
    let out = '';
    p.stdout.on('data', (d: Buffer) => (out += d.toString()));
    p.stdin.end();
    return { code: await p.exit, out };
  };

  const { code, out } = await read('DB_PASSWORD=canary\n');

  expect(code).toBe(0);
  const [text, ...rest] = JSON.parse(out) as [string, string[], Record<string, string>];
  expect(text).toBe('DB_PASSWORD=canary\n');
  expect(JSON.stringify(rest)).not.toContain('canary');
});

// The client needs the values for as long as the app runs. The CLI does not, and a descriptor it kept could be read through it.
test.skipIf(win32)('once the client was started, or could not be, the CLI has no descriptor of its env file', async () => {
  const text = `DB_PASSWORD=${'x'.repeat(4321)}\n`;
  const held = () =>
    readdirSync('/dev/fd').filter((fd) => {
      try {
        const st = fstatSync(Number(fd));
        return st.isFile() && st.nlink === 0 && st.size === text.length;
      } catch {
        // The descriptor that readdirSync itself had open.
        return false;
      }
    }).length;
  const fd = openUnnamed(text);
  expect(held()).toBe(1);
  closeSync(fd);

  for (const client of [port, createDockerPort('sbuild-no-such-docker-binary')]) {
    const p = client.spawn(['-e', 'process.stdin.resume()'], text);
    // Before the loop turns: the first of them still runs.
    expect(held()).toBe(0);
    p.stdin.end();
    await p.exit.catch(() => undefined);
  }
});

test('a missing docker binary is DockerUnavailableError, not an exit code', async () => {
  const missing = createDockerPort('sbuild-no-such-docker-binary');
  await expect(missing.run(['version'])).rejects.toBeInstanceOf(DockerUnavailableError);
  await expect(missing.spawn(['version']).exit).rejects.toBeInstanceOf(DockerUnavailableError);
  if (!win32) await expect(missing.spawn(['version'], 'A=1\n').exit).rejects.toBeInstanceOf(DockerUnavailableError);
});

describe('run with a signal', () => {
  const reason = new Error('cancelled');
  const alive = (pid: number): boolean => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };

  /**
   * A client that starts a process of its own, as `docker build` starts the buildx plugin, writes both PIDs to its
   * argument and goes on as `rest` says. The plugin writes to the client's own output and lives on when nobody reads
   * it. It is detached on Windows, where Node otherwise ends its children when it ends, which docker does not.
   */
  const client = (rest = 'setInterval(() => {}, 1000);'): string => `
const plugin = require('node:child_process').spawn(process.execPath, ['-e', 'process.stdout.on("error", () => undefined); setInterval(() => process.stdout.write("step\\\\n"), 20)'], {
  stdio: ['ignore', 'inherit', 'inherit'], detached: process.platform === 'win32',
});
require('node:fs').writeFileSync(process.argv[1], process.pid + ' ' + plugin.pid);
${rest}`;

  /** The PIDs of the client and of its plugin, once both are there. Whatever is left is ended after the test. */
  const started: number[] = [];
  const pids = async (file: string): Promise<[number, number]> => {
    await until(() => expect(existsSync(file) && readFileSync(file, 'utf8')).toMatch(/^\d+ \d+$/));
    const both = readFileSync(file, 'utf8').split(' ').map(Number) as [number, number];
    started.push(...both);
    return both;
  };
  afterEach(() => {
    for (const pid of started.splice(0)) if (alive(pid)) process.kill(pid, 'SIGKILL');
  });

  test('an abort ends the client and what it started, shows nothing after it and gives its reason', async () => {
    const pidFile = join(await tempDir(), 'pids');
    const screen = new PassThrough();
    let shown = '';
    screen.on('data', (d: Buffer) => (shown += d.toString()));
    const ac = new AbortController();
    // Outside Windows, where it is asked to end, the client says so on its way out, as docker does.
    const onTerm = 'process.on("SIGTERM", () => { process.stdout.write("cancelled\\n"); process.exit(1); }); setInterval(() => {}, 1000);';
    const result = port.run(['-e', client(onTerm), pidFile], undefined, screen, ac.signal);
    result.catch(() => undefined);
    const both = await pids(pidFile);
    await until(() => expect(shown).toContain('step\n'));

    ac.abort(reason);
    screen.write('last line\n');

    await expect(result).rejects.toBe(reason);
    await until(() => expect(both.filter(alive)).toEqual([]));
    await new Promise((r) => setTimeout(r, 100));
    expect(shown.endsWith('last line\n')).toBe(true);
  });

  test('a signal that has already aborted starts nothing', async () => {
    const pidFile = join(await tempDir(), 'pids');
    const program = vi.fn(() => process.execPath);

    await expect(createDockerPort(program).run(['-e', client(), pidFile], undefined, undefined, AbortSignal.abort(reason))).rejects.toBe(reason);

    expect(program).not.toHaveBeenCalled();
    await new Promise((r) => setTimeout(r, 500));
    expect(existsSync(pidFile)).toBe(false);
  });

  test('a client that ends by itself gives its result, and a later abort does nothing', async () => {
    const ac = new AbortController();
    const listeners = () => ['exit', 'SIGHUP', 'SIGQUIT', 'SIGBREAK'].map((name) => process.listenerCount(name));
    const before = listeners();

    expect(await port.run(['-e', 'process.stdout.write("built"); process.exit(3)'], undefined, undefined, ac.signal)).toMatchObject({ code: 3, stdout: 'built' });

    expect(getEventListeners(ac.signal, 'abort')).toEqual([]);
    ac.abort(reason);
    expect(listeners()).toEqual(before);
  });

  test('an abort as the client ends by itself gives the reason, never an exit code', async () => {
    const pidFile = join(await tempDir(), 'pids');
    const ac = new AbortController();
    const start = Date.now();
    // The client is gone, but its plugin still holds its output: the port has no result yet.
    const result = port.run(['-e', client('setTimeout(() => process.exit(0), 50);'), pidFile], undefined, undefined, ac.signal);
    result.catch(() => undefined);
    const [pid, plugin] = await pids(pidFile);
    await until(() => expect(alive(pid)).toBe(false));

    ac.abort(reason);

    await expect(result).rejects.toBe(reason);
    expect(Date.now() - start).toBeLessThan(15_000);
    // The process group outlives the client. On Windows nothing names the tree once the client is gone, so the plugin
    // lives on there (host-tools' endTree) and afterEach ends it.
    if (!win32) await until(() => expect(alive(plugin)).toBe(false));
  });

  // On Windows the kill cannot be ignored.
  if (!win32) {
    test('what a client leaves behind when it ends on the signal is ended by force', async () => {
      const pidFile = join(await tempDir(), 'pids');
      const ac = new AbortController();
      // It does not hold the client's output, so the client's own end is all that the port sees.
      const plugin = 'process.on("SIGTERM", () => undefined); require("node:fs").writeFileSync(process.argv[1], process.ppid + " " + process.pid); setInterval(() => {}, 1000)';
      const docker = `require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(plugin)}, process.argv[1]], { stdio: 'ignore' }); setInterval(() => {}, 1000);`;
      const result = port.run(['-e', docker, pidFile], undefined, undefined, ac.signal);
      result.catch(() => undefined);
      const both = await pids(pidFile);

      ac.abort(reason);

      await expect(result).rejects.toBe(reason);
      await until(() => expect(both.filter(alive)).toEqual([]));
    });

    test('a client that ignores the signal is ended by force after a bounded wait', async () => {
      const pidFile = join(await tempDir(), 'pids');
      const ac = new AbortController();
      const result = port.run(['-e', client('process.on("SIGTERM", () => undefined); setInterval(() => {}, 1000);'), pidFile], undefined, undefined, ac.signal);
      result.catch(() => undefined);
      const both = await pids(pidFile);
      const start = Date.now();

      ac.abort(reason);

      await expect(result).rejects.toBe(reason);
      expect(Date.now() - start).toBeLessThan(10_000);
      await until(() => expect(both.filter(alive)).toEqual([]));
    });
  }

  /** The real port in a process of its own, which aborts as soon as the client runs and exits in the same moment. */
  async function runProbe(then: string): Promise<{ code: number | null; signal: NodeJS.Signals | null; both: [number, number] }> {
    const outfile = join(await tempDir(), 'probe.cjs');
    await build({
      absWorkingDir: fileURLToPath(new URL('..', import.meta.url)),
      stdin: {
        contents: `
import { existsSync, readFileSync } from 'node:fs';
import { createDockerPort } from './src/docker.js';
const [script, file] = process.argv.slice(2);
const ac = new AbortController();
createDockerPort(process.execPath).run(['-e', script, file], undefined, undefined, ac.signal).catch(() => undefined);
const timer = setInterval(() => {
  if (!existsSync(file) || !readFileSync(file, 'utf8').includes(' ')) return;
  clearInterval(timer);
  ${then}
}, 20);`,
        resolveDir: fileURLToPath(new URL('..', import.meta.url)),
        loader: 'ts',
      },
      bundle: true,
      platform: 'node',
      format: 'cjs',
      target: 'node22',
      tsconfig: 'tsconfig.json',
      outfile,
      logLevel: 'silent',
    });
    const pidFile = join(await tempDir(), 'pids');
    const probe = spawn(process.execPath, [outfile, client('process.on("SIGTERM", () => undefined); setInterval(() => {}, 1000);'), pidFile], { stdio: 'ignore', windowsHide: true });
    const ended = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((r) => probe.once('exit', (code, signal) => r({ code, signal })));
    const both = await pids(pidFile);
    return { ...(await ended), both };
  }

  test('a process that exits right after the abort leaves nothing of the client', async () => {
    const { code, both } = await runProbe('ac.abort(); process.exit(7);');

    expect(code).toBe(7);
    await until(() => expect(both.filter(alive)).toEqual([]));
  });

  // Outside Windows the client has a process group of its own, which the terminal's signals do not reach. On Windows
  // Node raises SIGHUP when the console window is closed, and SIGBREAK. No process can send them there, so the probe emits
  // them.
  const endings: [what: string, then: string, end: { code: number | null; signal: NodeJS.Signals | null }][] = win32
    ? [
        ['a closed console window', 'process.emit("SIGHUP", "SIGHUP"); setTimeout(() => process.exit(1), 3000);', { code: 129, signal: null }],
        ['Ctrl+Break', 'process.emit("SIGBREAK", "SIGBREAK"); setTimeout(() => process.exit(1), 3000);', { code: 149, signal: null }],
      ]
    : [
        ['a hang-up', 'process.kill(process.pid, "SIGHUP");', { code: null, signal: 'SIGHUP' }],
        ['Ctrl+\\', 'process.kill(process.pid, "SIGQUIT");', { code: null, signal: 'SIGQUIT' }],
      ];
  test.each(endings)('%s ends the client and then this process as before', async (_what, then, end) => {
    const { code, signal, both } = await runProbe(then);

    expect({ code, signal }).toEqual(end);
    await until(() => expect(both.filter(alive)).toEqual([]));
  });
});

test('assertBindSource rejects a missing path and a wrong kind', async () => {
  const root = await tempDir();
  const dir = join(root, 'out');
  const file = join(root, 'guard');
  await mkdir(dir);
  await writeFile(file, 'binary');

  await expect(assertBindSource(dir, 'dir')).resolves.toBeUndefined();
  await expect(assertBindSource(file, 'file')).resolves.toBeUndefined();

  // Docker Desktop would create an empty folder for the missing one and bind it (spike S4).
  for (const [path, kind, code] of [
    [join(root, 'missing'), 'dir', 'MISSING'],
    [join(root, 'missing'), 'file', 'MISSING'],
    [file, 'dir', 'WRONG_KIND'],
    [dir, 'file', 'WRONG_KIND'],
  ] as const) {
    const err = await assertBindSource(path, kind).catch((e: unknown) => e);
    expect(err, `${path} ${kind}`).toBeInstanceOf(BindSourceError);
    expect(err).toMatchObject({ code });
  }
});
