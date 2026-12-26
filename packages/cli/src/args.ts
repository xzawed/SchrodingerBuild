import { isIP } from 'node:net';
import { isCommandArg, isEnvKey, isEnvValue, isMountPath, isPort, LIMITS } from '@sbuild/targets';
import { DEFAULT_PORT_BIND } from './docker-args.js';

/** A command line the CLI cannot read; exit code 2. The message may quote what the user typed. */
export class UsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UsageError';
  }
}

export const USAGE = `사용법:
  sbuild build [<대상>] [--out <폴더>] [--rebuild-env]
  sbuild test [<대상>] [--out <폴더>] [--rebuild-env]
  sbuild run <봉인 파일> [--server <URL>] [-p [<주소>:]<호스트 포트>:<컨테이너 포트>] [-e <키>=<값>]
             [--env-file <파일>] [--network <이름>] [-v <볼륨>:<경로>] [--rebuild-env]
             [--credential-file <파일> | --credential-stdin] [-- <인자>…]
  sbuild --version`;

/** Where `sbuild run` takes a deploy credential from (M14); undefined means it logs in. */
export type CredentialSource = { kind: 'file'; path: string } | { kind: 'stdin' };

export type Command =
  | { kind: 'version' }
  | { kind: 'build'; target: string | undefined; outDir: string; rebuildEnv: boolean }
  | { kind: 'test'; target: string | undefined; outDir: string; rebuildEnv: boolean }
  | {
      kind: 'run';
      bundlePath: string;
      server: string | undefined;
      publish: { host: number; container: number; bind: string }[];
      env: Record<string, string>;
      envFiles: string[];
      networks: string[];
      dataVolumes: { source: string; target: string }[];
      args: string[];
      rebuildEnv: boolean;
      credential: CredentialSource | undefined;
    };

const DOCKER_NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;

/** Walks `--flag value`, `--flag=value` and bare flags; everything after `--` is left as is. */
function* options(argv: string[], withValue: ReadonlySet<string>): Generator<{ flag?: string; value?: string; rest?: string[] }> {
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === '--') {
      yield { rest: argv.slice(i + 1) };
      return;
    }
    if (!a.startsWith('-') || a === '-') {
      yield { value: a };
      continue;
    }
    const eq = a.indexOf('=');
    const flag = a.startsWith('--') && eq > 0 ? a.slice(0, eq) : a;
    if (!withValue.has(flag)) {
      if (eq > 0 && a.startsWith('--')) throw new UsageError(`값을 받지 않는 선택지입니다: ${flag}`);
      yield { flag };
      continue;
    }
    const inline = a.startsWith('--') && eq > 0;
    const value = inline ? a.slice(eq + 1) : argv[++i];
    // `--out --rebuild-env` is a forgotten value, not a folder named --rebuild-env.
    if (value === undefined || (!inline && value.startsWith('-'))) throw new UsageError(`${flag}에 값이 없습니다`);
    yield { flag, value };
  }
}

/** `sbuild build` and `sbuild test` take the same options (M12 design 5.7). */
function parseTargetOptions(argv: string[], command: 'build' | 'test'): { target: string | undefined; outDir: string; rebuildEnv: boolean } {
  let target: string | undefined;
  let outDir = '';
  let rebuildEnv = false;
  for (const o of options(argv, new Set(['--out']))) {
    if (o.rest !== undefined) throw new UsageError(`${command}는 -- 뒤의 인자를 받지 않습니다`);
    if (o.flag === undefined) {
      if (target !== undefined) throw new UsageError('대상은 하나만 줄 수 있습니다');
      target = o.value;
    } else if (o.flag === '--out') {
      outDir = o.value!;
    } else if (o.flag === '--rebuild-env') {
      rebuildEnv = true;
    } else {
      throw new UsageError(`알 수 없는 선택지입니다: ${o.flag}`);
    }
  }
  return { target, outDir, rebuildEnv };
}

function parseBuild(argv: string[]): Command {
  return { kind: 'build', ...parseTargetOptions(argv, 'build') };
}

/** `sbuild test [<target>] [--out <folder>] [--rebuild-env]` (M12 design 5.7). */
export function parseTestArgs(argv: string[]): { kind: 'test'; target: string | undefined; outDir: string; rebuildEnv: boolean } {
  return { kind: 'test', ...parseTargetOptions(argv, 'test') };
}

/** `[<bind>:]<host>:<container>`; an IPv6 bind is written in brackets. */
function parsePublish(value: string): { host: number; container: number; bind: string } {
  let bind = DEFAULT_PORT_BIND;
  let ports = value;
  if (value.startsWith('[')) {
    const end = value.indexOf(']:');
    if (end < 0) throw new UsageError(`-p 값이 올바르지 않습니다: ${value}`);
    bind = value.slice(1, end);
    ports = value.slice(end + 2);
  } else if (value.split(':').length === 3) {
    bind = value.slice(0, value.indexOf(':'));
    ports = value.slice(bind.length + 1);
  }
  const parts = ports.split(':');
  const [host, container] = parts.map((p) => (/^[0-9]{1,5}$/.test(p) ? Number(p) : NaN));
  if (parts.length !== 2 || !isPort(host) || !isPort(container) || isIP(bind) === 0) {
    throw new UsageError(`-p 값이 올바르지 않습니다: ${value}`);
  }
  return { host, container, bind };
}

/**
 * `KEY=VALUE` for -e and for each line of an env file. An error names `where` and the rule, never the
 * entry: a value may be a secret, and a malformed line may be a pasted one.
 */
export function parseEnvEntry(entry: string, where: string): [string, string] {
  const eq = entry.indexOf('=');
  if (eq <= 0) throw new UsageError(`${where}: 환경 변수는 키=값이어야 합니다`);
  const key = entry.slice(0, eq);
  const value = entry.slice(eq + 1);
  if (!isEnvKey(key)) {
    // A reserved key is a name written on purpose; any other bad key may be part of a secret.
    if (/^SBUILD_[A-Za-z0-9_]*$/.test(key)) throw new UsageError(`${where}: SBUILD_로 시작하는 키는 쓸 수 없습니다: ${key}`);
    throw new UsageError(`${where}: 환경 변수 키는 영문자, 숫자, _로 쓰고 숫자로 시작할 수 없습니다`);
  }
  if (!isEnvValue(value)) throw new UsageError(`${where}: ${key}의 값에 NUL이 있습니다`);
  return [key, value];
}

/** An env file's text: KEY=VALUE lines; blank lines and lines starting with # are skipped. */
export function parseEnvFile(text: string, path: string): Record<string, string> {
  const env: Record<string, string> = {};
  text.split(/\r?\n/).forEach((line, i) => {
    if (line.trim() === '' || line.trimStart().startsWith('#')) return;
    const [k, v] = parseEnvEntry(line, `${path}의 ${i + 1}번째 줄`);
    env[k] = v;
  });
  return env;
}

function parseVolume(value: string): { source: string; target: string } {
  const colon = value.indexOf(':');
  const source = value.slice(0, colon);
  const target = value.slice(colon + 1);
  // isMountPath refuses /app, /work and what lies below them, and the default tmpfs mounts.
  if (colon <= 0 || !DOCKER_NAME.test(source) || !isMountPath(target)) throw new UsageError(`-v 값이 올바르지 않습니다: ${value}`);
  return { source, target };
}

function parseRun(argv: string[]): Command {
  const out: Extract<Command, { kind: 'run' }> = {
    kind: 'run',
    bundlePath: '',
    server: undefined,
    publish: [],
    env: {},
    envFiles: [],
    networks: [],
    dataVolumes: [],
    args: [],
    rebuildEnv: false,
    credential: undefined,
  };
  const setCredential = (source: CredentialSource) => {
    if (out.credential !== undefined) throw new UsageError('--credential-file과 --credential-stdin은 하나만, 한 번만 줄 수 있습니다');
    out.credential = source;
  };
  const withValue = new Set(['-p', '--publish', '-e', '--env', '--env-file', '--network', '-v', '--volume', '--server', '--credential-file']);
  for (const o of options(argv, withValue)) {
    if (o.rest !== undefined) {
      out.args = o.rest;
    } else if (o.flag === undefined) {
      if (out.bundlePath !== '') throw new UsageError('봉인 파일은 하나만 줄 수 있습니다. 앱 인자는 -- 뒤에 씁니다');
      out.bundlePath = o.value!;
    } else if (o.flag === '-p' || o.flag === '--publish') {
      out.publish.push(parsePublish(o.value!));
    } else if (o.flag === '-e' || o.flag === '--env') {
      const [k, v] = parseEnvEntry(o.value!, '-e');
      out.env[k] = v;
    } else if (o.flag === '--env-file') {
      out.envFiles.push(o.value!);
    } else if (o.flag === '--network') {
      const name = o.value!;
      if (!DOCKER_NAME.test(name) || ['host', 'none'].includes(name.toLowerCase())) throw new UsageError(`--network 값이 올바르지 않습니다: ${name}`);
      out.networks.push(name);
    } else if (o.flag === '-v' || o.flag === '--volume') {
      out.dataVolumes.push(parseVolume(o.value!));
    } else if (o.flag === '--server') {
      out.server = o.value!;
    } else if (o.flag === '--credential-file') {
      if (o.value === '') throw new UsageError('--credential-file에 값이 없습니다');
      setCredential({ kind: 'file', path: o.value! });
    } else if (o.flag === '--credential-stdin') {
      setCredential({ kind: 'stdin' });
    } else if (o.flag === '--rebuild-env') {
      out.rebuildEnv = true;
    } else {
      throw new UsageError(`알 수 없는 선택지입니다: ${o.flag}`);
    }
  }
  if (out.bundlePath === '') throw new UsageError('봉인 파일을 주세요');
  // The same limits as schrodinger.yml, so docker-args never refuses what the command line took.
  if (out.args.length > LIMITS.commandArgs - 1 || !out.args.every(isCommandArg)) throw new UsageError('-- 뒤의 인자는 빈 문자열이나 NUL을 담을 수 없습니다');
  if (new Set(out.dataVolumes.map((v) => v.target)).size !== out.dataVolumes.length) throw new UsageError('같은 경로에 -v를 둘 줄 수 없습니다');
  if (out.publish.length > LIMITS.ports) throw new UsageError(`-p는 ${LIMITS.ports}개까지입니다`);
  if (out.dataVolumes.length > LIMITS.mounts) throw new UsageError(`-v는 ${LIMITS.mounts}개까지입니다`);
  if (Object.keys(out.env).length > LIMITS.env) throw new UsageError(`-e는 ${LIMITS.env}개까지입니다`);
  return out;
}

export function parseArgs(argv: string[]): Command {
  try {
    return parseCommand(argv);
  } catch (err) {
    if (!(err instanceof UsageError)) throw err;
    // A credential glued to its option, or typed in another's place, would end up in a service's journal.
    throw new UsageError(err.message.replace(/sbdc_[A-Za-z0-9_-]*/g, 'sbdc_…'));
  }
}

function parseCommand(argv: string[]): Command {
  const [command, ...rest] = argv;
  if (command === '--version' && rest.length === 0) return { kind: 'version' };
  if (command === 'build') return parseBuild(rest);
  if (command === 'test') return parseTestArgs(rest);
  if (command === 'run') return parseRun(rest);
  throw new UsageError(command === undefined ? '명령을 주세요' : `알 수 없는 명령입니다: ${command}`);
}
