import { describe, expect, test } from 'vitest';
import { parseArgs, parseEnvEntry, parseEnvFile, parseTestArgs, UsageError } from '../src/args.js';

// A value may be a secret: an error names where the entry was, never its text (AGENTS.md).
const SECRET = 'sk-live-0123456789abcdef';

function messageOf(fn: () => unknown): string {
  try {
    fn();
  } catch (err) {
    expect(err).toBeInstanceOf(UsageError);
    return (err as Error).message;
  }
  throw new Error('expected a UsageError');
}

describe('deploy credential options', () => {
  const credential = (...argv: string[]) => {
    const c = parseArgs(['run', 'app.sbx', ...argv]);
    if (c.kind !== 'run') throw new Error('not a run');
    return c.credential;
  };

  test('run takes --credential-file <path>, --credential-file=<path> or --credential-stdin', () => {
    expect(credential()).toBeUndefined();
    expect(credential('--credential-file', '/etc/sbuild/app')).toEqual({ kind: 'file', path: '/etc/sbuild/app' });
    expect(credential('--credential-file=/etc/sbuild/app')).toEqual({ kind: 'file', path: '/etc/sbuild/app' });
    expect(credential('--credential-stdin')).toEqual({ kind: 'stdin' });
    // After -- they are the app's.
    expect(credential('--', '--credential-stdin')).toBeUndefined();
  });

  test('both, one twice, or an empty path is a UsageError', () => {
    for (const argv of [
      ['--credential-file', 'sk-live-path', '--credential-stdin'],
      ['--credential-stdin', '--credential-file', 'sk-live-path'],
      ['--credential-file', 'sk-live-path', '--credential-file', 'sk-live-path'],
      ['--credential-stdin', '--credential-stdin'],
      ['--credential-file='],
      ['--credential-file', ''],
      ['--credential-file'],
      ['--credential-file', '--credential-stdin'],
      ['--credential-stdin=' + SECRET],
    ]) {
      expect(messageOf(() => credential(...argv)), argv.join(' ')).not.toContain('sk-live');
    }
  });

  test('a deploy credential typed anywhere on the command line is not repeated in the error', () => {
    const secret = `sbdc_${'aB3_-'.repeat(8)}xyz`;
    for (const argv of [
      ['run', 'app.sbx', `--credential-file${secret}`],
      ['run', 'app.sbx', `-credential-file=${secret}`],
      ['run', 'app.sbx', `-p`, secret],
      ['run', 'app.sbx', '--network', `/${secret}`],
      ['build', `--credential-file${secret}`],
      [secret],
    ]) {
      const message = messageOf(() => parseArgs(argv));
      expect(message, argv.join(' ')).toContain('sbdc_…');
      expect(message, argv.join(' ')).not.toContain('aB3');
    }
    // Found only after the command line is read: an env file that is not there, or has a bad line.
    for (const message of [messageOf(() => parseEnvFile('no value', secret)), new UsageError(`x: ${secret}`).message]) {
      expect(message).toContain('sbdc_…');
      expect(message).not.toContain('aB3');
    }
    // The prefix alone is how an error names the format.
    expect(new UsageError('sbdc_로 시작하는').message).toBe('sbdc_로 시작하는');
  });

  test('build and test refuse both options', () => {
    for (const command of ['build', 'test']) {
      for (const argv of [['--credential-file', 'a'], ['--credential-file=a'], ['--credential-stdin']]) {
        messageOf(() => parseArgs([command, ...argv]));
      }
    }
  });
});

describe('env entries', () => {
  test('a malformed entry is reported by place and rule, never by its text', () => {
    for (const entry of [SECRET, `=${SECRET}`, `${SECRET}==`, `BAD KEY=${SECRET}`, `1KEY=${SECRET}`]) {
      const message = messageOf(() => parseEnvEntry(entry, '-e'));
      expect(message, entry).toContain('-e');
      expect(message, entry).not.toContain('sk-live');
      expect(message, entry).not.toContain('0123456789');
    }
    // A reserved key is a name, not a value: saying it helps.
    expect(messageOf(() => parseEnvEntry(`SBUILD_X=${SECRET}`, '-e'))).toContain('SBUILD_X');
    expect(messageOf(() => parseEnvEntry(`SBUILD_X=${SECRET}`, '-e'))).not.toContain('sk-live');
  });

  test('an env file is KEY=VALUE lines, # and blank lines skipped, and an error names the file and line', () => {
    expect(parseEnvFile('# comment\n\nA=1\r\nB=two=2\n', 'app.env')).toEqual({ A: '1', B: 'two=2' });

    const message = messageOf(() => parseEnvFile(`A=1\nTOKEN ${SECRET}\n`, 'app.env'));

    expect(message).toContain('app.env');
    expect(message).toContain('2');
    expect(message).not.toContain('sk-live');
  });
});

describe('parseArgs', () => {
  test('reads --version and build with its options', () => {
    expect(parseArgs(['--version'])).toEqual({ kind: 'version' });
    expect(parseArgs(['build'])).toEqual({ kind: 'build', target: undefined, outDir: '', rebuildEnv: false });
    expect(parseArgs(['build', 'api', '--out', 'D:\\x', '--rebuild-env'])).toEqual({ kind: 'build', target: 'api', outDir: 'D:\\x', rebuildEnv: true });
    expect(parseArgs(['build', '--out=../o'])).toMatchObject({ outDir: '../o' });
  });

  test('reads run with ports, env, networks, volumes, the server and arguments after --', () => {
    expect(
      parseArgs([
        'run',
        'b.sbx',
        '-p',
        '9000:80',
        '-p',
        '0.0.0.0:9001:81',
        '-p',
        '[::1]:9002:82',
        '-e',
        'A=1',
        '-e',
        'B=x=y',
        '--env-file',
        'app.env',
        '--network',
        'net',
        '-v',
        'data:/data',
        '--server',
        'https://s.example.test',
        '--rebuild-env',
        '--',
        'x',
        '--y',
      ]),
    ).toEqual({
      kind: 'run',
      bundlePath: 'b.sbx',
      server: 'https://s.example.test',
      publish: [
        { host: 9000, container: 80, bind: '127.0.0.1' },
        { host: 9001, container: 81, bind: '0.0.0.0' },
        { host: 9002, container: 82, bind: '::1' },
      ],
      env: { A: '1', B: 'x=y' },
      envFiles: ['app.env'],
      networks: ['net'],
      dataVolumes: [{ source: 'data', target: '/data' }],
      args: ['x', '--y'],
      rebuildEnv: true,
    });
  });

  test('refuses what it cannot read', () => {
    for (const argv of [
      [],
      ['launch'],
      ['build', '--nope'],
      ['build', 'a', 'b'],
      ['build', '--out'],
      ['run'],
      ['run', 'b.sbx', '-p', 'x'],
      ['run', 'b.sbx', '-p', '1.2.3:80:81'],
      ['run', 'b.sbx', '-p', '70000:80'],
      ['run', 'b.sbx', '-e', 'NOEQUALS'],
      ['run', 'b.sbx', '-e', 'SBUILD_X=1'],
      ['run', 'b.sbx', '-v', 'data'],
      ['run', 'b.sbx', '-v', 'data:/app/x'],
      ['build', '--out', '--rebuild-env'],
      ['run', 'b.sbx', '-e', '--', 'FOO=1'],
      ['run', 'b.sbx', '--', ''],
      ['run', 'b.sbx', '-v', 'one:/data', '-v', 'two:/data'],
      ['run', 'b.sbx', ...Array.from({ length: 17 }, (_, i) => ['-p', `${9000 + i}:80`]).flat()],
      ['--version', 'extra'],
    ]) {
      expect(() => parseArgs(argv), argv.join(' ')).toThrow(UsageError);
    }
  });
});

describe('parseTestArgs', () => {
  test('parseArgs sends test to parseTestArgs', () => {
    expect(parseArgs(['test', 'api'])).toEqual({ kind: 'test', target: 'api', outDir: '', rebuildEnv: false });
    // run's options do not leak into test.
    expect(() => parseArgs(['test', '--network', 'x'])).toThrow(UsageError);
    expect(() => parseArgs(['test', 'a.sbx', '-e', 'A=1'])).toThrow(UsageError);
  });

  test('reads what sbuild build reads', () => {
    expect(parseTestArgs([])).toEqual({ kind: 'test', target: undefined, outDir: '', rebuildEnv: false });
    expect(parseTestArgs(['api', '--out', 'o', '--rebuild-env'])).toEqual({ kind: 'test', target: 'api', outDir: 'o', rebuildEnv: true });
    expect(parseTestArgs(['--out=../r'])).toMatchObject({ outDir: '../r' });
  });

  test("refuses run's options and arguments after --", () => {
    for (const argv of [
      ['--network', 'x'],
      ['-e', 'A=1'],
      ['--env-file', 'f'],
      ['-v', 'a:/b'],
      ['-p', '1:2'],
      ['--server', 'https://s.example'],
      ['--', 'x'],
      ['a', 'b'],
      ['--out'],
      ['--nope'],
    ]) {
      expect(() => parseTestArgs(argv), argv.join(' ')).toThrow(UsageError);
    }
    expect(messageOf(() => parseTestArgs(['--', 'x']))).toContain('test');
  });
});
