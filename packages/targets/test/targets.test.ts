import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, test } from 'vitest';
import { parseTargets, selectTarget, TargetSelectError, TargetsConfigError, type Target } from '../src/targets.js';

const GIB = 1024 ** 3;

// The example in design 5.2, with the elided worker filled in.
const DESIGN_EXAMPLE = `devImage: python                     # M2 그대로
targets:
  api:
    dir: services/api
    build:
      dockerfile: build.Dockerfile
      command: [cargo, build, --release, --locked]
      artifacts:
        - target/release/api
      caches:
        - /cache/cargo
      writable: []
      network: true
      memory: 4g
    run:
      dockerfile: run.Dockerfile
      command: [./target/release/api]
      ports: [8080]
      env: { RUST_LOG: info }
      writable: []
  worker:
    dir: services/worker
    build:
      dockerfile: build.Dockerfile
      command: [go, build, -o, out/worker, .]
      artifacts: [out/worker]
      caches: [/cache/go]
      network: false
    run:
      dockerfile: run.Dockerfile
      command: [./out/worker]
`;

type Doc = { targets: Record<string, Record<string, unknown>> } & Record<string, unknown>;

function minimal(): Doc {
  return {
    targets: {
      api: {
        build: { dockerfile: 'b.Dockerfile', command: ['make'], artifacts: ['out'] },
        run: { dockerfile: 'r.Dockerfile', command: ['./out/app'] },
      },
    },
  };
}

// Tests poke at arbitrary shapes, including wrong types.
type Loose = Record<string, any>;

/** JSON is YAML 1.2, so a test builds the document as an object. */
function withApi(edit: (api: Loose) => void): string {
  const doc = minimal();
  edit(doc.targets.api!);
  return JSON.stringify(doc);
}

function configError(text: string): TargetsConfigError {
  try {
    parseTargets(text);
  } catch (err) {
    expect(err).toBeInstanceOf(TargetsConfigError);
    return err as TargetsConfigError;
  }
  throw new Error('parseTargets accepted the file');
}

describe('parseTargets', () => {
  test('parses the design example', () => {
    const targets = parseTargets(DESIGN_EXAMPLE);

    expect([...targets.keys()]).toEqual(['api', 'worker']);
    expect(targets.get('api')).toEqual<Target>({
      name: 'api',
      dir: 'services/api',
      build: {
        dockerfile: 'build.Dockerfile',
        command: ['cargo', 'build', '--release', '--locked'],
        artifacts: ['target/release/api'],
        caches: ['/cache/cargo'],
        writable: [],
        network: true,
        memoryBytes: 4 * GIB,
      },
      run: {
        dockerfile: 'run.Dockerfile',
        command: ['./target/release/api'],
        ports: [8080],
        env: { RUST_LOG: 'info' },
        writable: [],
      },
    });
    expect(targets.get('worker')).toEqual<Target>({
      name: 'worker',
      dir: 'services/worker',
      build: {
        dockerfile: 'build.Dockerfile',
        command: ['go', 'build', '-o', 'out/worker', '.'],
        artifacts: ['out/worker'],
        caches: ['/cache/go'],
        writable: [],
        network: false,
        memoryBytes: 2 * GIB,
      },
      run: { dockerfile: 'run.Dockerfile', command: ['./out/worker'], ports: [], env: {}, writable: [] },
    });
  });

  test("an omitted dir and '.' both mean the root", () => {
    const doc = minimal();
    doc.targets.dot = { ...doc.targets.api, dir: '.' };

    const targets = parseTargets(JSON.stringify(doc));

    expect(targets.get('api')!.dir).toBe('');
    expect(targets.get('dot')!.dir).toBe('');
    expect(parseTargets(withApi((t) => (t.dir = './services//api/'))).get('api')!.dir).toBe('services/api');
    expect(configError(withApi((t) => (t.dir = '/services/api'))).item).toBe('targets.api.dir');
    expect(configError(withApi((t) => (t.dir = '../up'))).item).toBe('targets.api.dir');
    expect(configError(withApi((t) => (t.dir = ''))).item).toBe('targets.api.dir');
  });

  test("'./' and '././' mean the root too, while '/' and '..' are still refused", () => {
    for (const root of ['./', './/', './.', '././']) {
      expect(parseTargets(withApi((t) => (t.dir = root))).get('api')!.dir, root).toBe('');
    }
    for (const bad of ['/', '..', './..', '//']) {
      expect(configError(withApi((t) => (t.dir = bad))).item, bad).toBe('targets.api.dir');
    }
  });

  test('unknown keys anywhere in targets are errors naming the key path', () => {
    const cases: [edit: Parameters<typeof withApi>[0], item: string][] = [
      [(t) => (t.build.netwrok = false), 'targets.api.build.netwrok'],
      [(t) => (t.run.port = 8080), 'targets.api.run.port'],
      [(t) => (t.colour = 'red'), 'targets.api.colour'],
    ];
    for (const [edit, item] of cases) {
      const err = configError(withApi(edit));
      expect(err.item).toBe(item);
      expect(err.message).toContain(item);
    }
    // Keys outside targets belong to the editor.
    const doc = { ...minimal(), devImage: 'not checked here', somethingElse: [1, 2] };
    expect(parseTargets(JSON.stringify(doc)).size).toBe(1);
  });

  test('rejects caches under /work or /app, SBUILD_ env keys, bad ports and memory outside 64m-64g', () => {
    const cases: [edit: Parameters<typeof withApi>[0], item: string][] = [
      [(t) => (t.build.caches = ['/work']), 'targets.api.build.caches[0]'],
      [(t) => (t.build.caches = ['/cache/ok', '/work/deps']), 'targets.api.build.caches[1]'],
      [(t) => (t.build.caches = ['/app/cache']), 'targets.api.build.caches[0]'],
      [(t) => (t.build.writable = ['/app']), 'targets.api.build.writable[0]'],
      [(t) => (t.run.writable = ['/app/state']), 'targets.api.run.writable[0]'],
      [(t) => (t.build.caches = ['/']), 'targets.api.build.caches[0]'],
      [(t) => (t.build.caches = ['cache/rel']), 'targets.api.build.caches[0]'],
      [(t) => (t.build.caches = ['/a/../b']), 'targets.api.build.caches[0]'],
      [(t) => (t.build.caches = ['/a//b']), 'targets.api.build.caches[0]'],
      [(t) => (t.build.caches = Array.from({ length: 33 }, (_, i) => `/c/${i}`)), 'targets.api.build.caches'],
      [(t) => (t.run.env = { SBUILD_TOKEN: 'x' }), 'targets.api.run.env.SBUILD_TOKEN'],
      [(t) => (t.run.env = { '1BAD': 'x' }), 'targets.api.run.env.1BAD'],
      [(t) => (t.run.env = { 'A-B': 'x' }), 'targets.api.run.env.A-B'],
      [(t) => (t.run.env = { PORT: 8080 }), 'targets.api.run.env.PORT'],
      [(t) => (t.run.env = Object.fromEntries(Array.from({ length: 65 }, (_, i) => [`V${i}`, 'x']))), 'targets.api.run.env'],
      [(t) => (t.run.ports = [0]), 'targets.api.run.ports[0]'],
      [(t) => (t.run.ports = [65536]), 'targets.api.run.ports[0]'],
      [(t) => (t.run.ports = [80.5]), 'targets.api.run.ports[0]'],
      [(t) => (t.run.ports = ['80']), 'targets.api.run.ports[0]'],
      [(t) => (t.run.ports = [80, 80]), 'targets.api.run.ports[1]'],
      [(t) => (t.run.ports = Array.from({ length: 17 }, (_, i) => 8000 + i)), 'targets.api.run.ports'],
      [(t) => (t.build.memory = '63m'), 'targets.api.build.memory'],
      [(t) => (t.build.memory = '65g'), 'targets.api.build.memory'],
      [(t) => (t.build.memory = '4gb'), 'targets.api.build.memory'],
      [(t) => (t.build.memory = '1.5g'), 'targets.api.build.memory'],
      [(t) => (t.build.memory = 4 * GIB), 'targets.api.build.memory'],
      [(t) => (t.build.network = 'false'), 'targets.api.build.network'],
    ];
    for (const [edit, item] of cases) {
      expect(configError(withApi(edit)).item, item).toBe(item);
    }
    const ok = parseTargets(
      withApi((t) => {
        t.build.caches = ['/workx', '/cache/a.b_c-d+e@f'];
        t.build.memory = '64m';
        t.run.env = { sbuild_lower: 'kept', _X: '' };
        t.run.ports = [1, 65535];
      }),
    ).get('api')!;
    expect(ok.build.caches).toEqual(['/workx', '/cache/a.b_c-d+e@f']);
    expect(ok.build.memoryBytes).toBe(64 * 1024 ** 2);
    expect(ok.run.env).toEqual({ sbuild_lower: 'kept', _X: '' });
    expect(ok.run.ports).toEqual([1, 65535]);
    expect(parseTargets(withApi((t) => (t.build.memory = '64G'))).get('api')!.build.memoryBytes).toBe(64 * GIB);
    expect(parseTargets(withApi((t) => (t.build.memory = '65536k'))).get('api')!.build.memoryBytes).toBe(64 * 1024 ** 2);
  });

  test('a leading hyphen in a target name is rejected', () => {
    const named = (name: string) => JSON.stringify({ targets: { [name]: minimal().targets.api } });

    expect(configError(named('-api')).item).toBe('targets.-api');
    expect(configError(named('Api')).item).toBe('targets.Api');
    expect(configError(named('a'.repeat(33))).item).toBe(`targets.${'a'.repeat(33)}`);
    expect(configError(named('')).item).toBe('targets.');
    expect(parseTargets(named('a'.repeat(32))).has('a'.repeat(32))).toBe(true);
    expect(parseTargets(named('0-a-b')).has('0-a-b')).toBe(true);
  });

  test('a missing or empty targets map is an error', () => {
    for (const text of ['devImage: go\n', 'targets: {}\n', 'targets: []\n', 'targets:\n', '', '# only a comment\n']) {
      expect(configError(text).item, JSON.stringify(text)).toBe('targets');
    }
    expect(configError(JSON.stringify({ targets: { api: 'make' } })).item).toBe('targets.api');
  });

  test('every target needs build and run, and each section its dockerfile, command and artifacts', () => {
    const cases: [edit: Parameters<typeof withApi>[0], item: string][] = [
      [(t) => delete t.run, 'targets.api.run'],
      [(t) => delete t.build, 'targets.api.build'],
      [(t) => delete t.build.dockerfile, 'targets.api.build.dockerfile'],
      [(t) => delete t.build.command, 'targets.api.build.command'],
      [(t) => delete t.build.artifacts, 'targets.api.build.artifacts'],
      [(t) => delete t.run.dockerfile, 'targets.api.run.dockerfile'],
      [(t) => delete t.run.command, 'targets.api.run.command'],
      [(t) => (t.run = null), 'targets.api.run'],
    ];
    for (const [edit, item] of cases) {
      expect(configError(withApi(edit)).item, item).toBe(item);
    }
  });

  test('command and artifacts are bounded lists', () => {
    const cases: [edit: Parameters<typeof withApi>[0], item: string][] = [
      [(t) => (t.build.command = []), 'targets.api.build.command'],
      [(t) => (t.build.command = 'make all'), 'targets.api.build.command'],
      [(t) => (t.build.command = Array.from({ length: 257 }, () => 'x')), 'targets.api.build.command'],
      [(t) => (t.build.command = ['make', '']), 'targets.api.build.command[1]'],
      [(t) => (t.build.command = ['make', 42]), 'targets.api.build.command[1]'],
      [(t) => (t.run.command = ['x'.repeat(4097)]), 'targets.api.run.command[0]'],
      [(t) => (t.run.command = ['a\u0000b']), 'targets.api.run.command[0]'],
      [(t) => (t.build.artifacts = []), 'targets.api.build.artifacts'],
      [(t) => (t.build.artifacts = Array.from({ length: 65 }, (_, i) => `out/${i}`)), 'targets.api.build.artifacts'],
      [(t) => (t.build.artifacts = ['out', '../src']), 'targets.api.build.artifacts[1]'],
      [(t) => (t.build.artifacts = ['out', '/abs']), 'targets.api.build.artifacts[1]'],
      [(t) => (t.run.env = { A: 'a\u0000b' }), 'targets.api.run.env.A'],
    ];
    for (const [edit, item] of cases) {
      expect(configError(withApi(edit)).item, item).toBe(item);
    }
    const long = parseTargets(withApi((t) => (t.run.command = ['x'.repeat(4096)]))).get('api')!;
    expect(long.run.command[0]).toHaveLength(4096);
  });

  test('dockerfile goes through normalizeRelPath', () => {
    expect(parseTargets(withApi((t) => (t.build.dockerfile = './docker//b.Dockerfile'))).get('api')!.build.dockerfile).toBe(
      'docker/b.Dockerfile',
    );
    expect(configError(withApi((t) => (t.build.dockerfile = '../b.Dockerfile'))).item).toBe('targets.api.build.dockerfile');
    expect(configError(withApi((t) => (t.run.dockerfile = '/r.Dockerfile'))).item).toBe('targets.api.run.dockerfile');
    expect(configError(withApi((t) => (t.run.dockerfile = 7))).item).toBe('targets.api.run.dockerfile');
  });

  test('cache and writable paths that would bend a docker mount spec or repeat a mount are rejected', () => {
    const cases: [edit: Parameters<typeof withApi>[0], item: string][] = [
      [(t) => (t.build.caches = ['/cache/a,type=bind']), 'targets.api.build.caches[0]'],
      [(t) => (t.build.caches = ['/cache/a:rw']), 'targets.api.build.caches[0]'],
      [(t) => (t.build.writable = ['/data/a=b']), 'targets.api.build.writable[0]'],
      [(t) => (t.build.writable = ['/data/a b']), 'targets.api.build.writable[0]'],
      [(t) => (t.build.writable = ['/data/./b']), 'targets.api.build.writable[0]'],
      [(t) => (t.build.writable = ['/tmp']), 'targets.api.build.writable[0]'],
      [(t) => (t.run.writable = ['/root']), 'targets.api.run.writable[0]'],
      [(t) => (t.build.caches = ['/cache/x', '/cache/x']), 'targets.api.build.caches[1]'],
      [(t) => ((t.build.caches = ['/cache/x']), (t.build.writable = ['/cache/x'])), 'targets.api.build.writable[0]'],
      // The guard's folder: docker would refuse a second mount at the guard's own target.
      [(t) => (t.build.caches = ['/.sbuild']), 'targets.api.build.caches[0]'],
      [(t) => (t.build.writable = ['/.sbuild/sbuild-guard']), 'targets.api.build.writable[0]'],
      [(t) => (t.run.writable = ['/.sbuild/x']), 'targets.api.run.writable[0]'],
    ];
    for (const [edit, item] of cases) {
      expect(configError(withApi(edit)).item, item).toBe(item);
    }
    expect(parseTargets(withApi((t) => (t.build.caches = ['/root/.cargo', '/tmp/x']))).get('api')!.build.caches).toEqual([
      '/root/.cargo',
      '/tmp/x',
    ]);
  });

  test('the upper bounds are accepted and omitted keys take their defaults', () => {
    const max = parseTargets(
      withApi((t) => {
        t.build.command = Array.from({ length: 256 }, () => 'x');
        t.build.artifacts = Array.from({ length: 64 }, (_, i) => `out/${i}`);
        t.build.caches = Array.from({ length: 32 }, (_, i) => `/c/${i}`);
        t.build.writable = Array.from({ length: 32 }, (_, i) => `/w/${i}`);
        t.run.writable = Array.from({ length: 32 }, (_, i) => `/w/${i}`);
        t.run.env = Object.fromEntries(Array.from({ length: 64 }, (_, i) => [`V${i}`, 'x']));
        t.run.ports = Array.from({ length: 16 }, (_, i) => 8000 + i);
      }),
    ).get('api')!;
    expect(max.build.command).toHaveLength(256);
    expect(max.build.artifacts).toHaveLength(64);
    expect(max.build.caches).toHaveLength(32);
    expect(max.build.writable).toHaveLength(32);
    expect(max.run.writable).toHaveLength(32);
    expect(Object.keys(max.run.env)).toHaveLength(64);
    expect(max.run.ports).toHaveLength(16);

    const defaults = parseTargets(JSON.stringify(minimal())).get('api')!;
    expect(defaults.build).toMatchObject({ caches: [], writable: [], network: true, memoryBytes: 2 * GIB });
    expect(defaults.run).toMatchObject({ ports: [], env: {}, writable: [] });
  });

  test('the file rules still apply, as TargetsConfigError', () => {
    expect(configError('a: &x 1\nb: *x\n').item).toBe('yaml');
    expect(configError('targets: 1\ntargets: 2\n').item).toBe('yaml');
    expect(configError('- targets\n').item).toBe('root');
    expect(configError(`# ${'x'.repeat(64 * 1024)}\n`).item).toBe('size');
  });

  test('errors never carry a value', () => {
    const edits: Parameters<typeof withApi>[0][] = [
      (t) => (t.build.dockerfile = '../SECRET'),
      (t) => (t.build.caches = ['/work/SECRET']),
      (t) => (t.build.memory = 'SECRETg'),
      (t) => (t.run.ports = ['SECRET']),
      (t) => (t.run.command = ['SECRET\u0000']),
      (t) => (t.run.env = { OK: 7, X: 'SECRET' }),
      (t) => (t.build.artifacts = ['SECRET/../x']),
      (t) => (t.dir = '/SECRET'),
      (t) => (t.build.netwrok = 'SECRET'),
    ];
    for (const edit of edits) {
      const err = configError(withApi(edit));
      expect(err.message).not.toContain('SECRET');
      expect(err.item).not.toContain('SECRET');
    }
  });

  test('a key is named without control characters and at a bounded length', () => {
    // ESC, a bidi override and the line and paragraph separators would each bend a terminal or a log line.
    const escape = configError(withApi((t) => (t.build['net\u001b[31mwork\u202e\u2028\u2029'] = false)));
    expect(escape.item).toMatch(/^targets\.api\.build\.net.*work/);
    expect(escape.item).not.toMatch(/[\u0000-\u001f\u007f-\u009f\u202e\u2028\u2029]/);
    const long = configError(withApi((t) => (t.build['k'.repeat(500)] = 1)));
    expect(long.item.length).toBeLessThan(120);
  });

  test('a test section takes command and reports', () => {
    const api = (edit: (t: Loose) => void) => parseTargets(withApi(edit)).get('api')!;
    expect(api((t) => (t.test = { command: ['cargo', 'test'], reports: ['target/reports/*.xml'] })).test).toEqual({
      command: ['cargo', 'test'],
      reports: ['target/reports/*.xml'],
    });
    expect(api((t) => (t.test = { command: ['go', 'test', './...'] })).test).toEqual({ command: ['go', 'test', './...'], reports: [] });
    expect(api((t) => (t.test = { command: ['pytest'], reports: [] })).test).toEqual({ command: ['pytest'], reports: [] });
    // Without a test section the target has no test key at all, so a whole-target comparison stays as it was.
    expect('test' in api(() => undefined)).toBe(false);
    expect('test' in api((t) => (t.test = null))).toBe(false);
  });

  test('a test section refuses what build would refuse, with the key path', () => {
    const cases: [edit: Parameters<typeof withApi>[0], item: string, problem: TargetsConfigError['problem']][] = [
      [(t) => (t.test = { command: ['x'], network: false }), 'targets.api.test.network', 'unknown key'],
      [(t) => (t.test = { command: [] }), 'targets.api.test.command', 'invalid'],
      [(t) => (t.test = { reports: ['out'] }), 'targets.api.test.command', 'missing'],
      [(t) => (t.test = { command: ['x', 'a\0b'] }), 'targets.api.test.command[1]', 'invalid'],
      [(t) => (t.test = { command: ['x'], reports: ['/abs'] }), 'targets.api.test.reports[0]', 'invalid'],
      [(t) => (t.test = { command: ['x'], reports: ['ok', 'a/../b'] }), 'targets.api.test.reports[1]', 'invalid'],
      [(t) => (t.test = { command: ['x'], reports: [7] }), 'targets.api.test.reports[0]', 'invalid'],
      [(t) => (t.test = { command: ['x'], reports: Array.from({ length: 65 }, (_, i) => `r${i}`) }), 'targets.api.test.reports', 'invalid'],
      [(t) => (t.test = { command: ['x'], reports: 'out' }), 'targets.api.test.reports', 'invalid'],
      [(t) => (t.test = []), 'targets.api.test', 'invalid'],
      [(t) => (t.test = 'cargo test'), 'targets.api.test', 'invalid'],
    ];
    for (const [edit, item, problem] of cases) {
      const err = configError(withApi(edit));
      expect(err.item, item).toBe(item);
      expect(err.problem, item).toBe(problem);
    }
  });

  test('run stays required when a target has test', () => {
    const err = configError(
      withApi((t) => {
        t.test = { command: ['x'] };
        delete t.run;
      }),
    );
    expect(err.item).toBe('targets.api.run');
    expect(err.problem).toBe('missing');
  });
});

describe('selectTarget', () => {
  test('selectTarget needs a name only when there are several targets', () => {
    const one = parseTargets(JSON.stringify(minimal()));
    expect(selectTarget(one, undefined).name).toBe('api');
    expect(selectTarget(one, 'api').name).toBe('api');
    expect(() => selectTarget(one, 'nope')).toThrow(TargetSelectError);

    const two = parseTargets(DESIGN_EXAMPLE);
    expect(() => selectTarget(two, undefined)).toThrow(/^target name required/);
    expect(() => selectTarget(two, undefined)).toThrow(TargetSelectError);
    expect(selectTarget(two, 'worker').name).toBe('worker');
    const unknown = (() => {
      try {
        selectTarget(two, 'wrkr\u001b');
      } catch (err) {
        return err as Error;
      }
      throw new Error('accepted');
    })();
    expect(unknown).toBeInstanceOf(TargetSelectError);
    expect(unknown.message).toContain('api, worker');
    expect(unknown.message).not.toContain('wrkr');
  });
});

describe('examples/schrodinger.yml', () => {
  const examples = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'examples');

  test('the node target parses strictly', () => {
    const targets = parseTargets(readFileSync(join(examples, 'schrodinger.yml'), 'utf8'));
    expect(targets.get('node')).toMatchObject({
      dir: 'node',
      build: {
        dockerfile: 'build.Dockerfile',
        command: ['sh', '-c', 'npm ci && npx tsc -p . && cp canary.txt dist/'],
        artifacts: ['dist'],
        caches: ['/cache/npm'],
        network: true,
      },
      run: { dockerfile: 'run.Dockerfile', command: ['node', 'dist/server.js'], ports: [8084] },
    });
  });

  test('the node example ignores node_modules and its build output', () => {
    // An unignored node_modules would sync thousands of files to the repository (M5-B1 plan, Review Focus 2),
    // and a local tsc run would sync dist/.
    const lines = readFileSync(join(examples, 'node', '.gitignore'), 'utf8').split(/\r?\n/);
    expect(lines).toContain('node_modules/');
    expect(lines).toContain('dist/');
  });

  test('the cpp target parses strictly', () => {
    // No caches in the file: the parser fills an empty list.
    const targets = parseTargets(readFileSync(join(examples, 'schrodinger.yml'), 'utf8'));
    expect(targets.get('cpp')).toMatchObject({
      dir: 'cpp',
      build: {
        dockerfile: 'build.Dockerfile',
        command: ['sh', '-c', 'cmake -S . -B out -G Ninja -DCMAKE_BUILD_TYPE=Release && cmake --build out'],
        artifacts: ['out/sbuild-example-cpp'],
        caches: [],
        network: false,
      },
      run: { dockerfile: 'run.Dockerfile', command: ['./out/sbuild-example-cpp'], ports: [8085] },
    });
  });

  test('the cpp example ignores its build output and the clangd index', () => {
    // Unignored, a local build or clangd's index would sync hundreds of files to the repository (M5-B2 plan,
    // Review Focus 3).
    const lines = readFileSync(join(examples, 'cpp', '.gitignore'), 'utf8').split(/\r?\n/);
    expect(lines).toContain('out/');
    expect(lines).toContain('build/');
    expect(lines).toContain('.cache/');
  });

  test('the java target parses strictly', () => {
    // `package` installs nothing, so the cache keeps only what Maven downloaded (M5 language design 6).
    const targets = parseTargets(readFileSync(join(examples, 'schrodinger.yml'), 'utf8'));
    expect(targets.get('java')).toMatchObject({
      dir: 'java',
      build: {
        dockerfile: 'build.Dockerfile',
        command: ['mvn', '-B', '-q', '-Dmaven.repo.local=/cache/m2', 'package'],
        artifacts: ['target/sbuild-example-java.jar'],
        caches: ['/cache/m2'],
        network: true,
      },
      run: { dockerfile: 'run.Dockerfile', command: ['java', '-jar', 'target/sbuild-example-java.jar'], ports: [8086] },
    });
  });

  test('the java example ignores target', () => {
    // jdt.ls and Maven compile into target/; unignored, it would sync to the repository (M5-B3 plan).
    const lines = readFileSync(join(examples, 'java', '.gitignore'), 'utf8').split(/\r?\n/);
    expect(lines).toContain('target/');
  });

  test('the csharp target parses strictly', () => {
    // No package references, so the restore needs no network and no cache (M5-B4 plan).
    const targets = parseTargets(readFileSync(join(examples, 'schrodinger.yml'), 'utf8'));
    expect(targets.get('csharp')).toMatchObject({
      dir: 'csharp',
      build: {
        dockerfile: 'build.Dockerfile',
        command: ['dotnet', 'publish', '-c', 'Release', '-o', 'out'],
        artifacts: ['out'],
        caches: [],
        network: false,
      },
      run: { dockerfile: 'run.Dockerfile', command: ['dotnet', 'out/SbuildExample.dll'], ports: [8087] },
    });
  });

  test('the csharp example ignores bin, obj and out', () => {
    // The C# extension and dotnet build write bin/ and obj/; unignored, they would sync to the repository (M5-B4 plan).
    const lines = readFileSync(join(examples, 'csharp', '.gitignore'), 'utf8').split(/\r?\n/);
    expect(lines).toContain('bin/');
    expect(lines).toContain('obj/');
    expect(lines).toContain('out/');
  });
});
