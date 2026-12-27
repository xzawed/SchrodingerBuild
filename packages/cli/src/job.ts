import { randomBytes } from 'node:crypto';
import { StringDecoder } from 'node:string_decoder';
import type { EndReason, MonitorClock, ServerClient } from '@sbuild/edit-client';
import { tmpfsVolumeCreateArgs, type GuardMount, type JobIds } from './docker-args.js';
import type { DockerPort, DockerProcess } from './docker.js';
import { HelperError, type HelperErrorCode } from './helper/errors.js';
import type { Prompter } from './session.js';
import { DOCKER_STOP_TIMEOUT_S, GUARD_DEADLINE_S, GUARD_GRACE_S, GUARD_PING_MS } from './timing.js';

export interface CommandDeps {
  docker: DockerPort;
  client: (server: string) => ServerClient;
  prompter: Prompter;
  clock: MonitorClock;
  interrupts: { on(cb: () => void): void };
  stdout: NodeJS.WritableStream;
  stderr: NodeJS.WritableStream;
  guardMount(): Promise<GuardMount>;
  /** Builds the image when it is missing; an aborted `signal` ends that build. */
  helperImage(signal: AbortSignal): Promise<string>;
  /** Absolute host path of the seccomp profile every container runs with (`SECCOMP_FILE` in dist). */
  seccompProfile(): string;
  /** Whether stdout or stderr failed before the job existed (main.ts: `watchOutput`). */
  outputFailed?(): boolean;
  /** Decides how the app's environment reaches docker (docker-args.ts `appEnv`); `process.platform` unless a test says otherwise. */
  platform?: NodeJS.Platform;
  /**
   * The uid and gid `sbuild test`'s reports are handed to (M12 design 5.4), or undefined where the
   * host has none: Windows, where Docker Desktop's file sharing writes as the host user.
   */
  hostOwner(): { uid: number; gid: number } | undefined;
}

/**
 * Keeps a failing stdout or stderr (EPIPE: its reader went away, `2>&1 | true`) from killing the CLI
 * before a Job listens, and remembers it. Node's stdio streams stay undestroyed after the error, so a
 * Job made later could not tell from the stream itself. Returns whether one has failed.
 */
export function watchOutput(streams: NodeJS.WritableStream[]): () => boolean {
  let failed = false;
  for (const stream of streams) stream.on('error', () => (failed = true));
  return () => failed;
}

/** Ctrl+C, and SIGTERM (a service manager stopping the unit), as the same interrupt. Windows never sends SIGTERM. */
export function signalInterrupts(process: Pick<NodeJS.EventEmitter, 'on'>): CommandDeps['interrupts'] {
  return {
    on: (cb) => {
      for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, cb);
    },
  };
}

export const EXIT = { OK: 0, FAILED: 1, USAGE: 2, SESSION_ENDED: 3, INTERRUPTED: 130 } as const;

/** Why a job stopped before its end: Ctrl+C or SIGTERM, the login or the credential ended, or its output closed. */
export class Cancelled extends Error {
  constructor(
    readonly why: 'interrupt' | 'session' | 'output',
    readonly reason?: EndReason,
  ) {
    super(why);
    this.name = 'Cancelled';
  }
}

export class DockerFailed extends Error {
  constructor(readonly step: 'volume') {
    super(`docker failed: ${step}`);
    this.name = 'DockerFailed';
  }
}

/** The app container did not show as running in time; the helper keeps the volume and the job fails. */
export class AppNotStarted extends Error {
  constructor() {
    super('the app container did not start');
    this.name = 'AppNotStarted';
  }
}

// How long cleanup waits for a container to go after asking it to stop: the guard's grace plus
// docker stop's own timeout, with room to spare. A docker that hangs past this is left to the guard.
const CHILD_EXIT_WAIT_MS = (GUARD_GRACE_S + DOCKER_STOP_TIMEOUT_S + 5) * 1000;
// docker run --rm removes the container just after it exits; until then the volume is in use.
const VOLUME_RM_TRIES = 10;
const VOLUME_RM_DELAY_MS = 300;

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** `promise`, or `signal`'s reason as soon as it aborts. */
export function until<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (v) => {
        signal.removeEventListener('abort', onAbort);
        resolve(v);
      },
      (err: unknown) => {
        signal.removeEventListener('abort', onAbort);
        reject(err);
      },
    );
  });
}

type Kind = 'helper' | 'build' | 'app';

export interface Child {
  kind: Kind;
  name: string;
  proc: DockerProcess;
  code: Promise<number>;
  done: boolean;
  inputEnded: boolean;
}

type Event = Record<string, unknown>;

/** The helper's one-line JSON events, read as they come. */
class HelperEvents {
  readonly #events: Event[] = [];
  #closed = false;
  #wake: (() => void) | undefined;

  constructor(stdout: NodeJS.ReadableStream, exit: Promise<number>) {
    let text = '';
    // One decoder for the stream: a chunk may end inside a multi-byte character of the run section.
    const decoder = new StringDecoder('utf8');
    stdout.on('data', (d: Buffer | string) => {
      text += typeof d === 'string' ? d : decoder.write(d);
      for (let i = text.indexOf('\n'); i >= 0; i = text.indexOf('\n')) {
        const line = text.slice(0, i);
        text = text.slice(i + 1);
        try {
          const event = JSON.parse(line) as unknown;
          if (typeof event === 'object' && event !== null) this.#events.push(event as Event);
        } catch {
          // Not an event; the helper writes nothing else, so this is noise from docker.
        }
      }
      this.#wake?.();
    });
    const close = () => {
      this.#closed = true;
      this.#wake?.();
    };
    stdout.on('end', close);
    void exit.then(close, close);
  }

  /** The next `name` event; an `error` event or the helper's exit before it rejects. */
  async next(name: string, signal: AbortSignal): Promise<Event> {
    for (;;) {
      const i = this.#events.findIndex((e) => e.event === name || e.event === 'error');
      if (i >= 0) {
        const [event] = this.#events.splice(i, 1) as [Event];
        if (event.event !== 'error') return event;
        const num = (v: unknown) => (typeof v === 'number' ? v : undefined);
        throw new HelperError(String(event.code) as HelperErrorCode, { failed: num(event.failed), pattern: num(event.pattern) });
      }
      if (this.#closed) throw new HelperError('INTERNAL');
      await until(new Promise<void>((r) => (this.#wake = r)), signal);
    }
  }
}

/**
 * One build or run: its ids, the containers it started, the pings that keep their guards (and the
 * helper) alive, and how it stops. The first interrupt cancels the job gracefully; the second ends
 * every docker stdin at once, so the guards and the helper stop on EOF while the CLI exits.
 */
export class Job {
  readonly ids: JobIds;
  readonly forced: Promise<void>;
  readonly #deps: CommandDeps;
  readonly #controller = new AbortController();
  readonly #children = new Map<Kind, Child>();
  #events: HelperEvents | undefined;
  #volume: string | undefined;
  #stopPings: (() => void) | undefined;
  #interrupts = 0;
  #outputClosed = false;
  /** Set when cleanup starts: the job's work is over, so a closed output has nothing left to stop. */
  #finished = false;
  #force!: () => void;

  constructor(deps: CommandDeps, projectId: string) {
    this.#deps = deps;
    this.ids = { job: randomBytes(6).toString('hex'), projectId, createdAtSec: Math.floor(deps.clock.now() / 1000) };
    this.forced = new Promise((r) => (this.#force = r));
    deps.interrupts.on(() => this.#interrupt());
    // `sbuild run … | head`, or `2>&1 | head`: once a reader of the CLI's output is gone, nothing more
    // can be shown. Without a listener the EPIPE would kill the CLI with its session still open and
    // its emptied volume left for a later sweep. The listeners stay, so a late EPIPE never crashes it.
    for (const stream of [deps.stdout, deps.stderr]) stream.on('error', () => this.#onOutputClosed());
    // An output that failed before the job (main.ts kept it from crashing the CLI) stops it at once.
    if (deps.outputFailed?.() === true) this.#onOutputClosed();
  }

  get signal(): AbortSignal {
    return this.#controller.signal;
  }

  until<T>(promise: Promise<T>): Promise<T> {
    promise.catch(() => undefined);
    return until(promise, this.signal);
  }

  /** For what ends by itself soon after the first interrupt: `promise`, or Cancelled at the second. */
  untilForced<T>(promise: Promise<T>): Promise<T> {
    promise.catch(() => undefined);
    return Promise.race([promise, this.forced.then(() => Promise.reject(new Cancelled('interrupt')))]);
  }

  cancel(why: Cancelled['why'], reason?: EndReason): void {
    if (this.signal.aborted) return;
    this.#controller.abort(new Cancelled(why, reason));
    // The guards are told to stop; a ping would only keep them waiting for the grace.
    this.#stopPings?.();
    for (const child of this.#children.values()) this.#stop(child);
  }

  async createVolume(kind: 'build' | 'run', bytes: number): Promise<string> {
    const name = `sbuild-${kind}-${this.ids.job}`;
    // Named before docker answers: if it hangs and the job is cancelled, cleanup still tries the volume.
    this.#volume = name;
    // Labelled with the time it is made. The job may have waited at the login questions for minutes, and another
    // CLI's sweep would take a volume with the job's time for an old one before the helper holds it (design 5.9).
    const ids = { ...this.ids, createdAtSec: Math.floor(this.#deps.clock.now() / 1000) };
    const r = await this.until(this.#deps.docker.run(tmpfsVolumeCreateArgs(name, ids, kind, bytes)));
    if (r.code !== 0) {
      // Docker refused it: there is nothing to remove.
      this.#volume = undefined;
      throw new DockerFailed('volume');
    }
    return name;
  }

  spawn(kind: Kind, args: string[], envFile?: string): Child {
    this.signal.throwIfAborted();
    const proc = this.#deps.docker.spawn(args, envFile);
    const child: Child = { kind, name: `sbuild-${kind}-${this.ids.job}`, proc, code: proc.exit, done: false, inputEnded: false };
    child.code = proc.exit.finally(() => {
      child.done = true;
    });
    child.code.catch(() => undefined);
    if (kind === 'helper') this.#events = new HelperEvents(proc.stdout, child.code);
    // A build's or an app's output belongs on screen (design 5.10). Still read once stdout is closed,
    // so the container is never held up by a full pipe.
    else proc.stdout.on('data', (d: Buffer) => this.#outputClosed || this.#deps.stdout.write(d));
    this.#children.set(kind, child);
    return child;
  }

  /** Writes the key frame; once written, the frame and the key buffers it was made from are zeroed. */
  writeFrame(helper: Child, frame: Buffer, keys: Buffer[]): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      helper.proc.stdin.write(frame, (err) => {
        frame.fill(0);
        for (const k of keys) k.fill(0);
        if (err) reject(err);
        else resolve();
      });
    });
  }

  helperEvent(name: string): Promise<Event> {
    if (this.#events === undefined) return Promise.reject(new HelperError('INTERNAL'));
    return this.#events.next(name, this.signal);
  }

  send(kind: Kind, line: string): void {
    const child = this.#children.get(kind);
    if (child !== undefined && !child.inputEnded) child.proc.stdin.write(`${line}\n`);
  }

  /**
   * Every GUARD_PING_MS a ping to each container still running, the helper included. One that goes out later than the
   * guards wait for it says so: this process stood still, and they may have ended their commands. `elapsed` is not the
   * system clock: the guards do not count a step of that either.
   */
  startPings(elapsed: () => number = () => performance.now()): void {
    let last = elapsed();
    const tellLate = () => {
      const now = elapsed();
      if (now - last > GUARD_DEADLINE_S * 1000) {
        this.#deps.stderr.write(
          `컨테이너에 신호를 ${GUARD_DEADLINE_S}초 넘게 보내지 못했습니다. 그사이 감시와 도우미가 작업을 끝냈을 수 있습니다(출력을 받는 쪽이 읽기를 멈추거나 PC가 절전하면 생깁니다).\n`,
        );
      }
      last = now;
    };
    const tick = () => {
      tellLate();
      for (const child of this.#children.values()) if (!child.done) this.send(child.kind, 'ping');
      clear = this.#deps.clock.setTimeout(tick, GUARD_PING_MS);
    };
    let clear = this.#deps.clock.setTimeout(tick, GUARD_PING_MS);
    this.#stopPings = () => {
      this.#stopPings = undefined;
      clear();
      // The end of a container may be seen before the timer that was due while this process stood still.
      tellLate();
    };
  }

  /** Waits a while for `kind` to exit on its own, as the helper does after sealed or release. */
  async settle(kind: Kind, ms: number): Promise<void> {
    const child = this.#children.get(kind);
    if (child === undefined || child.done) return;
    await Promise.race([child.code.catch(() => undefined), sleep(ms)]);
  }

  /**
   * Stops what still runs, waits (bounded) for it to go, and removes the volume. The volume goes last:
   * docker refuses to remove one a container still uses.
   */
  async cleanup(): Promise<void> {
    this.#finished = true;
    this.#stopPings?.();
    for (const child of this.#children.values()) this.#stop(child);
    await Promise.all([...this.#children.values()].map((c) => Promise.race([c.code.catch(() => undefined), sleep(CHILD_EXIT_WAIT_MS)])));
    for (const child of this.#children.values()) this.#endInput(child);
    if (this.#volume !== undefined) await this.#removeVolume(this.#volume);
  }

  #stop(child: Child): void {
    if (child.done || child.inputEnded) return;
    if (child.kind === 'helper') {
      // The helper wipes its keys and exits on abort, and on EOF.
      this.send('helper', 'abort');
      this.#endInput(child);
    } else {
      this.send(child.kind, 'stop');
      void this.#deps.docker.run(['stop', '-t', String(DOCKER_STOP_TIMEOUT_S), child.name]).catch(() => undefined);
    }
  }

  #endInput(child: Child): void {
    if (child.inputEnded) return;
    child.inputEnded = true;
    child.proc.stdin.end();
  }

  async #removeVolume(name: string): Promise<void> {
    for (let i = 0; i < VOLUME_RM_TRIES; i++) {
      const r = await this.#deps.docker.run(['volume', 'rm', name]).catch(() => undefined);
      if (r?.code === 0) return;
      await sleep(VOLUME_RM_DELAY_MS);
    }
    this.#deps.stderr.write('볼륨을 지우지 못했습니다. 다음 실행이 정리합니다.\n');
  }

  /**
   * A reader of stdout or stderr went away. Stops as the first Ctrl+C does, once: the next Ctrl+C is
   * the second press, and a later write error counts as nothing. The notice may itself land in the
   * closed pipe; its error comes back here and is ignored.
   */
  #onOutputClosed(): void {
    if (this.#outputClosed) return;
    this.#outputClosed = true;
    if (this.#finished || this.signal.aborted) return;
    this.#interrupts = 1;
    this.#deps.stderr.write('\n출력을 받는 쪽이 닫혀 멈춥니다. 정리하는 중입니다(Ctrl+C를 누르면 바로 끝냅니다).\n');
    this.cancel('output');
  }

  #interrupt(): void {
    this.#interrupts++;
    if (this.#interrupts === 1) {
      this.#deps.stderr.write('\n중단합니다. 정리하는 중입니다(한 번 더 누르면 바로 끝냅니다).\n');
      this.cancel('interrupt');
    } else {
      this.#deps.stderr.write('바로 끝냅니다. 감시와 도우미가 표준입력이 닫힌 것을 보고 컨테이너를 끝냅니다.\n');
      for (const child of this.#children.values()) this.#endInput(child);
      this.#force();
    }
  }
}
