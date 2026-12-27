import { execFile } from 'node:child_process';
import { mkdir, symlink } from 'node:fs/promises';
import { delimiter, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { build } from 'esbuild';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { PLANTED_NAMES, plantPrograms, runInPlanted, startedByBareName } from '../../host-tools/test/planted.js';
import { DockerUnavailableError, systemDocker } from '../src/docker.js';
import { cloneHead, findClone } from '../src/repo.js';
import { PROJECT, useTempDirs, win32 } from './helper-fixtures.js';

const run = promisify(execFile);
const root = fileURLToPath(new URL('..', import.meta.url));
const tempDir = useTempDirs();

async function newClone(): Promise<string> {
  const clone = await tempDir();
  await run('git', ['init', '-q', clone]);
  await run('git', ['-C', clone, 'config', '--local', 'sbuild.server', 'https://sbuild.example.test']);
  await run('git', ['-C', clone, 'config', '--local', 'sbuild.projectId', PROJECT]);
  return clone;
}

/** The real modules, with the real process.cwd() and process.env of the child. */
const PROBE = `
import { systemDocker } from './src/docker.js';
import { cloneHead, findClone } from './src/repo.js';
async function main() {
  const clone = await findClone(process.cwd()).then((c) => c.projectId, (err) => err.code);
  await cloneHead(process.cwd()).catch(() => undefined);
  await systemDocker.run(['help']).catch(() => undefined);
  const spawned = systemDocker.spawn(['help']);
  spawned.stdout.resume();
  await spawned.exit.catch(() => undefined);
  process.stdout.write(clone);
}
void main();
`;

async function bundleProbe(): Promise<string> {
  const outfile = join(await tempDir(), 'probe.cjs');
  await build({
    absWorkingDir: root,
    stdin: { contents: PROBE, resolveDir: root, loader: 'ts' },
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'node22',
    tsconfig: 'tsconfig.json',
    outfile,
    logLevel: 'silent',
  });
  return outfile;
}

/** Another spelling of the folder, as an 8.3 name or a `subst` drive is. */
async function linkTo(folder: string): Promise<string> {
  const link = join(await tempDir(), 'link');
  await symlink(folder, link, win32 ? 'junction' : 'dir');
  return link;
}

// Not test.skipIf for the Windows case: scripts/test-linux.mjs fails on any skipped test of this package.
const PATHS: Array<[string, (clone: string) => string | Promise<string>]> = [
  ['a "." entry in PATH', () => `.${delimiter}${process.env.PATH ?? ''}`],
  ["the clone's own path in PATH", (clone) => `${clone}${delimiter}${process.env.PATH ?? ''}`],
  ['a folder link to the clone in PATH', async (clone) => `${await linkTo(clone)}${delimiter}${process.env.PATH ?? ''}`],
];
// Windows looks a bare name up in the working directory before PATH.
if (win32) PATHS.push(['the working directory', () => process.env.PATH ?? '']);

describe('git and docker come from PATH, not from the folder sbuild runs in', () => {
  test.each(PATHS)('%s', async (_name, pathFor) => {
    const planted = await plantPrograms(await newClone(), await tempDir());
    const path = await pathFor(planted.dir);
    expect(await startedByBareName(planted, path)).toEqual([...PLANTED_NAMES]);

    const { out, started } = await runInPlanted(planted, path, [await bundleProbe()]);

    expect(started).toEqual([]);
    expect(out).toBe(PROJECT);
  });
});

test('a .git folder that is no repository does not narrow what counts as the clone', async () => {
  const planted = await plantPrograms(await newClone(), await tempDir());
  const inner = join(planted.dir, 'inner');
  await mkdir(join(inner, '.git'), { recursive: true });
  const path = `${planted.dir}${delimiter}${process.env.PATH ?? ''}`;

  const { out, started } = await runInPlanted({ ...planted, dir: inner }, path, [await bundleProbe()]);

  expect(started).toEqual([]);
  // git itself passes over that folder: the command works in the clone above it.
  expect(out).toBe(PROJECT);
});

describe('without git or docker on PATH', () => {
  afterEach(() => vi.unstubAllEnvs());

  test('the git calls say that there is no git, not that the folder is no clone', async () => {
    const clone = await newClone();
    vi.stubEnv('PATH', await tempDir());

    await expect(findClone(clone)).rejects.toMatchObject({ name: 'RepoError', code: 'GIT_MISSING' });
    await expect(cloneHead(clone)).rejects.toMatchObject({ name: 'RepoError', code: 'GIT_MISSING' });
  });

  test('docker is unavailable, and a spawned client has streams that ended', async () => {
    vi.stubEnv('PATH', await tempDir());

    await expect(systemDocker.run(['version'], 'input')).rejects.toBeInstanceOf(DockerUnavailableError);
    const p = systemDocker.spawn(['version']);
    let out = '';
    p.stdout.on('data', (d: Buffer) => (out += d.toString()));
    const ended = new Promise((r) => p.stdout.once('close', r));
    const written = new Promise((r) => p.stdin.write('frame', r));
    await expect(p.exit).rejects.toBeInstanceOf(DockerUnavailableError);
    // Job.writeFrame waits for this callback to wipe the keys.
    expect(await written).toBeInstanceOf(Error);
    await ended;
    expect(out).toBe('');
  });
});
