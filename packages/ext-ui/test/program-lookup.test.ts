import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { promisify } from 'node:util';
import { build } from 'esbuild';
import { afterEach, expect, test, vi } from 'vitest';
import { PLANTED_NAMES, plantPrograms, runInPlanted, startedByBareName } from '../../host-tools/test/planted.js';
import { scanCommand } from '../src/dev-scan.js';
import { docker, dockerAvailable, dockerQuiet } from '../src/docker.js';
import { openGitContext } from '../src/host-git.js';
import { commitsBehindUpstream, detectProtectedRepo, gitExitCode, readSbuildConfig, writeSbuildConfig } from '../src/repo.js';

const run = promisify(execFile);
// This package is CommonJS (no import.meta); vitest defines __dirname for test files.
const root = join(__dirname, '..');
const PROJECT = '0123abcd-4567-89ab-cdef-0123456789ab';
const TEST_MS = 60_000;
const temps: string[] = [];

afterEach(async () => {
  vi.unstubAllEnvs();
  for (const dir of temps.splice(0)) await rm(dir, { recursive: true, force: true });
});

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'sbuild-ui-lookup-'));
  temps.push(dir);
  return dir;
}

async function newClone(at?: string): Promise<string> {
  const clone = at ?? (await tempDir());
  await run('git', ['init', '-q', clone]);
  await run('git', ['-C', clone, 'config', '--local', 'sbuild.projectId', PROJECT]);
  return clone;
}

/**
 * The real modules, with the real process.cwd() and process.env of the child. `argv[2]` is the empty hooks folder;
 * with `argv[3]` only the calls that know the clone are made (the docker calls do not, docs/extension.md).
 */
const PROBE = `
import { scanCommand } from './src/dev-scan.js';
import { docker, dockerQuiet } from './src/docker.js';
import { openGitContext } from './src/host-git.js';
import { commitsBehindUpstream, projectIdInConfigFile, readSbuildConfig } from './src/repo.js';
async function main() {
  const clone = process.cwd();
  const hooks = process.argv[2];
  const config = await readSbuildConfig(clone).then((c) => c.projectId, () => 'failed');
  const inFile = await projectIdInConfigFile(clone, hooks);
  await commitsBehindUpstream(clone, { cwd: hooks });
  const opened = await openGitContext(clone, hooks);
  if (process.argv[3] === undefined) {
    await docker(['help']);
    await dockerQuiet(['help'], { timeoutMs: 20_000 });
    await scanCommand(['git', 'help'], [], { timeoutMs: 20_000 });
    await scanCommand(['docker', 'help'], [], { timeoutMs: 20_000 });
  }
  process.stdout.write(JSON.stringify([config, inFile, 'unavailable' in opened ? opened.unavailable : 'opened']));
}
void main();
`;

/** `inner`: the calls work in a clone inside the one with the programs, as a submodule is. */
async function expectNothingPlantedRuns(
  pathFor: (clone: string) => string | Promise<string>,
  calls: 'all' | 'clone' = 'all',
  inner = false,
): Promise<void> {
  const planted = await plantPrograms(await newClone(), await tempDir());
  const path = await pathFor(planted.dir);
  const hooks = join(await tempDir(), 'hooks');
  await mkdir(hooks);
  const probe = join(await tempDir(), 'probe.cjs');
  await build({
    absWorkingDir: root,
    stdin: { contents: PROBE, resolveDir: root, loader: 'ts' },
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'node20',
    tsconfig: 'tsconfig.json',
    outfile: probe,
    logLevel: 'silent',
  });
  expect(await startedByBareName(planted, path)).toEqual([...PLANTED_NAMES]);

  const dir = inner ? await newClone(join(planted.dir, 'inner')) : planted.dir;
  const { out, started } = await runInPlanted({ ...planted, dir }, path, [probe, hooks, ...(calls === 'clone' ? [calls] : [])]);

  expect(started).toEqual([]);
  expect(JSON.parse(out)).toEqual([PROJECT, PROJECT, 'opened']);
}

// Windows looks a bare name up in the working directory before PATH.
test.runIf(process.platform === 'win32')(
  'on Windows git and docker are not taken from the working directory',
  () => expectNothingPlantedRuns(() => process.env.PATH ?? ''),
  TEST_MS,
);

test(
  'git and docker are not taken from a "." entry in PATH',
  () => expectNothingPlantedRuns(() => `.${delimiter}${process.env.PATH ?? ''}`),
  TEST_MS,
);

test(
  "git is not taken from the clone's own path in PATH",
  () => expectNothingPlantedRuns((clone) => `${clone}${delimiter}${process.env.PATH ?? ''}`, 'clone'),
  TEST_MS,
);

test(
  'git is not taken from a folder link to the clone in PATH',
  () =>
    expectNothingPlantedRuns(async (clone) => {
      const link = join(await tempDir(), 'link');
      await symlink(clone, link, process.platform === 'win32' ? 'junction' : 'dir');
      return `${link}${delimiter}${process.env.PATH ?? ''}`;
    }, 'clone'),
  TEST_MS,
);

test(
  'git is not taken from a clone around the clone',
  () => expectNothingPlantedRuns((clone) => `${clone}${delimiter}${process.env.PATH ?? ''}`, 'clone', true),
  TEST_MS,
);

test('without git on PATH the calls fail as they do when git cannot start', async () => {
  const clone = await newClone();
  const hooks = join(await tempDir(), 'hooks');
  vi.stubEnv('PATH', await tempDir());

  const failure = await readSbuildConfig(clone).catch((err: unknown) => err);
  expect(failure).toBeInstanceOf(Error);
  expect((failure as Error).name).toBe('Error');
  expect(failure).toMatchObject({ code: 'ENOENT' });
  expect(gitExitCode(failure)).toBeUndefined();
  await expect(writeSbuildConfig(clone, { projectId: PROJECT })).rejects.toMatchObject({ code: 'ENOENT' });
  expect(await commitsBehindUpstream(clone, { cwd: hooks })).toBeUndefined();
  // Only the file headers are left to tell, and this clone has none.
  expect(await detectProtectedRepo(clone)).toBeUndefined();
  expect(await openGitContext(clone, hooks)).toEqual({ unavailable: 'no-git' });
});

test('without docker on PATH every start answers -1', async () => {
  vi.stubEnv('PATH', await tempDir());

  expect(await docker(['version'], { input: 'x' })).toEqual({ code: -1, stdout: '', stderr: '' });
  expect(await dockerQuiet(['version'], { timeoutMs: 5_000 })).toBe(-1);
  expect(await dockerAvailable()).toBe(false);
  expect((await scanCommand(['docker', 'version'], [], { timeoutMs: 5_000 })).error).toBe('SpawnFailed');
});
