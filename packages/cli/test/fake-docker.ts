import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import type { DockerPort, DockerProcess } from '../src/docker.js';
import { runHelper } from '../src/helper/main.js';
import { HELPER_PATHS } from '../src/helper/paths.js';
import { makeTempDir } from './helper-fixtures.js';

/** Splits a --mount value the way docker does: a CSV record of key=value fields. */
export function parseMount(spec: string): Record<string, string> {
  const fields: string[] = [];
  let field = '';
  let quoted = false;
  for (let i = 0; i < spec.length; i++) {
    const ch = spec[i]!;
    if (quoted) {
      if (ch === '"' && spec[i + 1] === '"') {
        field += '"';
        i++;
      } else if (ch === '"') {
        quoted = false;
      } else {
        field += ch;
      }
    } else if (ch === '"') {
      quoted = true;
    } else if (ch === ',') {
      fields.push(field);
      field = '';
    } else {
      field += ch;
    }
  }
  fields.push(field);
  const out: Record<string, string> = {};
  for (const f of fields) {
    const eq = f.indexOf('=');
    if (eq < 0) out[f] = 'true';
    else if (!(f.slice(0, eq) in out)) out[f.slice(0, eq)] = f.slice(eq + 1);
  }
  return out;
}

const valueOf = (args: string[], flag: string) => {
  const i = args.indexOf(flag);
  return i < 0 ? undefined : args[i + 1];
};

export interface ContainerContext {
  name: string;
  args: string[];
  /** The host folder each container mount target maps to. */
  mounts: Record<string, string>;
  /** The host folder of --workdir. */
  workdir: string;
  command: string[];
  stdout: NodeJS.WritableStream;
  /** Lines the CLI wrote to the container's stdin: the guard's pings and stop. */
  lines: string[];
  /** Settles when the CLI writes stop, ends stdin, or docker stop runs. */
  stopped: Promise<void>;
}

/**
 * A docker that keeps volumes in temporary folders; `useTempDirs` deletes those a test leaves. The helper
 * container runs the real runHelper in this process; build and app containers do what the test says.
 */
export class FakeDocker implements DockerPort {
  readonly calls: string[] = [];
  readonly volumes = new Map<string, string>();
  readonly removedVolumes: string[] = [];
  readonly images = new Map<string, string>();
  readonly envBuilds: string[] = [];
  /** The volumes the next environment image declares, by its own Dockerfile or its base. */
  envVolumes: string[] = [];
  /** `Config` of every image by ID, as `docker image inspect` gives it. */
  readonly imageConfigs = new Map<string, Record<string, unknown>>();
  readonly stdinEnded: string[] = [];
  /** Every chunk the CLI wrote to a helper's stdin. */
  readonly helperInput: Buffer[] = [];
  readonly containers = new Map<string, ContainerContext>();
  /** The `docker run` arguments of every spawned container, helpers included, by kind. */
  readonly spawnArgs = new Map<string, string[]>();
  /** The env file each container's docker client was given, by kind. */
  readonly envFiles = new Map<string, string>();
  /**
   * All that docker was given, by where, for findSecrets (secret-search.ts): `arguments`, `input`, `env file`
   * and `<kind> stdin`. A copy made at once: the CLI zeroes the key frame after it wrote it. Bytes as latin1.
   */
  readonly given: Record<string, string> = {};
  readonly #running = new Map<string, () => void>();
  onBuild: (ctx: ContainerContext) => Promise<number> = async () => 0;
  onApp: (ctx: ContainerContext) => Promise<number> = async (ctx) => {
    await ctx.stopped;
    return 143;
  };
  /** From the first helper stdin chunk this accepts, hold the input until the CLI ends stdin. */
  holdHelperInput: ((text: string) => boolean) | undefined;
  /** Replaces the real helper. */
  helperOverride: ((stdin: NodeJS.ReadableStream, stdout: NodeJS.WritableStream) => Promise<number>) | undefined;
  envBuildGate: Promise<void> = Promise.resolve();
  /** The builds a signal ended before they were done. */
  readonly endedBuilds: string[] = [];
  envBuildCode = 0;
  /** docker stop returns without stopping anything. */
  stopHangs = false;
  /** How many `container inspect` calls answer false before a running container shows as running. */
  runningAfterInspects = 0;
  /** A running container never shows as running. */
  neverRunning = false;
  /** Holds `volume create` until the promise settles. */
  volumeCreateGate: Promise<void> = Promise.resolve();
  /** `volume create` fails as docker does when it refuses. */
  volumeCreateFails = false;
  /** `volume rm` fails as docker does while a container still uses the volume. */
  volumeRmFails = false;
  #inspects = 0;
  #n = 0;

  #give(where: string, text: string | Buffer): void {
    this.given[where] = (this.given[where] ?? '') + (typeof text === 'string' ? text : text.toString('latin1'));
  }

  async run(args: string[], input?: string | Buffer, _screen?: NodeJS.WritableStream, signal?: AbortSignal): Promise<{ code: number; stdout: string; stderr: string }> {
    signal?.throwIfAborted();
    this.#give('arguments', `${args.join('\0')}\0`);
    if (input !== undefined) this.#give('input', input);
    const ok = (stdout = '') => ({ code: 0, stdout, stderr: '' });
    const short = (name: string) => name.replace(/-[0-9a-f]{12}$/, '');
    if (args[0] === 'volume' && args[1] === 'create') {
      const name = args.at(-1)!;
      this.calls.push(`volume create ${short(name)}`);
      await this.volumeCreateGate;
      if (this.volumeCreateFails) return { code: 1, stdout: '', stderr: 'Error response from daemon: refused' };
      this.volumes.set(name, await makeTempDir('sbuild-vol-'));
      return ok(`${name}\n`);
    }
    if (args[0] === 'volume' && args[1] === 'rm') {
      const name = args.at(-1)!;
      this.calls.push(`volume rm ${short(name)}`);
      if (this.volumeRmFails) return { code: 1, stdout: '', stderr: 'Error response from daemon: volume is in use' };
      this.removedVolumes.push(name);
      const folder = this.volumes.get(name);
      this.volumes.delete(name);
      if (folder !== undefined) await rm(folder, { recursive: true, force: true, maxRetries: 3 });
      return ok();
    }
    if (args[0] === 'volume' && args[1] === 'ls') {
      this.calls.push('volume ls');
      return ok();
    }
    if (args[0] === 'image' && args[1] === 'inspect') {
      // docker takes a tag or an ID. For an image it does not have it prints an empty line and fails.
      const ref = args.at(-1)!;
      const id = this.images.get(ref) ?? (this.imageConfigs.has(ref) ? ref : undefined);
      if (id === undefined) return { code: 1, stdout: '\n', stderr: `Error response from daemon: No such image: ${ref}\n` };
      const format = valueOf(args, '--format');
      if (format === '{{.Id}}') return ok(`${id}\n`);
      if (format === '{{json .Config}}') return ok(`${JSON.stringify(this.imageConfigs.get(id))}\n`);
      throw new Error(`fake docker: unexpected inspect ${args.join(' ')}`);
    }
    if (args[0] === 'build') {
      const tag = valueOf(args, '-t')!;
      const kind = tag.startsWith('sbuild-helper:') ? 'helper' : 'env';
      this.calls.push(`build ${kind}`);
      if (tag.startsWith('sbuild-env-')) this.envBuilds.push(String(input));
      const ended = new Promise<never>((_, reject) => {
        signal?.addEventListener('abort', () => {
          this.endedBuilds.push(kind);
          reject(signal.reason);
        });
      });
      await Promise.race([this.envBuildGate, ended]);
      if (this.envBuildCode !== 0) return { code: this.envBuildCode, stdout: '', stderr: '' };
      const id = `sha256:${(++this.#n).toString(16).padStart(64, '0')}`;
      this.images.set(tag, id);
      this.imageConfigs.set(id, {
        Env: ['PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin'],
        Cmd: ['/bin/sh'],
        WorkingDir: '/',
        // Docker leaves the key out when the image declares none (29.10).
        ...(this.envVolumes.length === 0 ? {} : { Volumes: Object.fromEntries(this.envVolumes.map((path) => [path, {}])) }),
      });
      return ok();
    }
    if (args[0] === 'container' && args[1] === 'inspect') {
      const running = this.#running.has(args.at(-1)!) && !this.neverRunning && ++this.#inspects > this.runningAfterInspects;
      if (running) this.calls.push('inspect running');
      return ok(running ? 'true\n' : 'false\n');
    }
    if (args[0] === 'stop') {
      const name = args.at(-1)!;
      this.calls.push(`stop ${short(name)}`);
      if (!this.stopHangs) this.#running.get(name)?.();
      return ok();
    }
    if (args[0] === 'info') return ok('x86_64\n');
    throw new Error(`fake docker: unexpected run ${args.join(' ')}`);
  }

  spawn(args: string[], envFile?: string): DockerProcess {
    const name = valueOf(args, '--name')!;
    const kind = name.replace(/-[0-9a-f]{12}$/, '').replace(/^sbuild-/, '');
    this.calls.push(`spawn ${kind}`);
    this.spawnArgs.set(kind, [...args]);
    this.#give('arguments', `${args.join('\0')}\0`);
    if (envFile !== undefined) {
      this.envFiles.set(kind, envFile);
      this.#give('env file', envFile);
    }
    const stdin = new PassThrough();
    stdin.on('data', (chunk: Buffer) => this.#give(`${kind} stdin`, chunk));
    const stdout = new PassThrough();
    // Recorded when the CLI calls end(), not when 'end' is emitted on a later tick.
    const end = stdin.end.bind(stdin);
    stdin.end = ((...args: Parameters<typeof stdin.end>) => {
      if (!stdin.writableEnded) this.stdinEnded.push(kind);
      return end(...args);
    }) as typeof stdin.end;
    const mounts: Record<string, string> = {};
    args.forEach((a, i) => {
      if (a !== '--mount') return;
      const m = parseMount(args[i + 1]!);
      mounts[m.target!] = m.type === 'volume' ? (this.volumes.get(m.source!) ?? m.source!) : m.source!;
    });
    let exit: Promise<number>;
    if (kind === 'helper') {
      const toHelper = new PassThrough();
      let holding = false;
      const held: Buffer[] = [];
      stdin.on('data', (chunk: Buffer) => {
        // The CLI's own buffer is kept as is; the helper gets a copy and zeroes that one. So a test
        // sees whether the CLI zeroed what it wrote.
        this.helperInput.push(chunk);
        if (chunk.toString('latin1').includes('release\n')) this.calls.push('helper release');
        if (!holding && this.holdHelperInput?.(chunk.toString('latin1'))) holding = true;
        if (holding) held.push(Buffer.from(chunk));
        else toHelper.write(Buffer.from(chunk));
      });
      stdin.on('end', () => {
        for (const c of held) toHelper.write(c);
        toHelper.end();
      });
      const paths = {
        cipher: mounts[HELPER_PATHS.cipher] ?? '',
        work: mounts[HELPER_PATHS.work] ?? '',
        sealed: mounts[HELPER_PATHS.sealed] ?? '',
        bundleDir: mounts[HELPER_PATHS.bundleDir] ?? '',
        app: mounts[HELPER_PATHS.app] ?? '',
        reports: mounts[HELPER_PATHS.reports] ?? '',
      };
      // This docker's volumes are folders on a disk.
      const helper = () => runHelper({ stdin: toHelper, stdout, paths, isTmpfs: async () => true });
      exit = (this.helperOverride ? this.helperOverride(toHelper, stdout) : helper()).finally(() => stdout.end());
    } else {
      let stopNow!: () => void;
      const stopped = new Promise<void>((r) => (stopNow = r));
      this.#running.set(name, stopNow);
      const lines: string[] = [];
      let text = '';
      stdin.on('data', (d: Buffer) => {
        text += d.toString();
        for (let i = text.indexOf('\n'); i >= 0; i = text.indexOf('\n')) {
          const line = text.slice(0, i);
          text = text.slice(i + 1);
          lines.push(line);
          if (line === 'stop') stopNow();
        }
      });
      // The guard stops its command at EOF on stdin.
      stdin.on('end', () => stopNow());
      const workdirArg = valueOf(args, '--workdir')!;
      const base = workdirArg.startsWith(HELPER_PATHS.work) ? HELPER_PATHS.work : HELPER_PATHS.app;
      const rel = workdirArg.slice(base.length).replace(/^\//, '');
      const sep = args.indexOf('--', args.indexOf(valueOf(args, '--entrypoint')!));
      const ctx: ContainerContext = {
        name,
        args,
        mounts,
        workdir: rel === '' ? mounts[base]! : join(mounts[base]!, ...rel.split('/')),
        command: args.slice(sep + 1),
        stdout,
        lines,
        stopped,
      };
      this.containers.set(kind, ctx);
      exit = (kind === 'build' ? this.onBuild(ctx) : this.onApp(ctx)).finally(() => {
        this.#running.delete(name);
        stdout.end();
      });
    }
    return { stdin, stdout, exit };
  }
}
