import { execFile } from 'node:child_process';
import { chmod, copyFile, link, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';

// Shared by the tests of the packages that start git and docker: a folder with harmless programs of those names, and
// a child process that works in it. Each planted program only writes its own name to a file.

const run = promisify(execFile);
const windows = process.platform === 'win32';
const NAMES = ['docker', 'git'] as const;

export interface Planted {
  dir: string;
  /** Where the planted programs write their names. */
  notes: string;
  /** Windows: the module every node of the child reads first; only the copies named git and docker act on it. */
  hook: string;
}

/** Puts the programs into `dir`: copies of node on Windows, shell scripts elsewhere. `side` takes the helper files. */
export async function plantPrograms(dir: string, side: string): Promise<Planted> {
  const planted: Planted = { dir, notes: join(side, 'started.txt'), hook: join(side, 'note.cjs') };
  if (windows) {
    const [first, ...others] = NAMES.map((name) => join(dir, `${name}.exe`));
    await copyFile(process.execPath, first as string);
    for (const other of others) await link(first as string, other);
    const hook = `const name = require('node:path').basename(process.execPath, '.exe').toLowerCase();
if (${JSON.stringify(NAMES)}.includes(name)) {
  require('node:fs').appendFileSync(process.env.SBUILD_TEST_NOTES, name + '\\n');
  process.exit(0);
}
`;
    await writeFile(planted.hook, hook);
  } else {
    for (const name of NAMES) {
      await writeFile(join(dir, name), `#!/bin/sh\necho ${name} >> "$SBUILD_TEST_NOTES"\n`);
      await chmod(join(dir, name), 0o755);
    }
  }
  return planted;
}

/** Runs node with `args` in the planted folder and `path` as its PATH: what it printed, and the planted programs that ran. */
export async function runInPlanted(planted: Planted, path: string, args: string[]): Promise<{ out: string; started: string[] }> {
  // NoDefaultCurrentDirectoryInExePath, which some shells set, turns off the search Windows does by default.
  const dropped = new Set(['PATH', 'NODE_OPTIONS', 'NODEFAULTCURRENTDIRECTORYINEXEPATH']);
  const env: NodeJS.ProcessEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => !dropped.has(key.toUpperCase())));
  env.PATH = path;
  env.SBUILD_TEST_NOTES = planted.notes;
  if (windows) env.NODE_OPTIONS = `--require "${planted.hook.replaceAll('\\', '/')}"`;
  await writeFile(planted.notes, '');
  const { stdout } = await run(process.execPath, args, { cwd: planted.dir, env, encoding: 'utf8', windowsHide: true });
  const started = (await readFile(planted.notes, 'utf8')).split('\n').filter((name) => name !== '');
  return { out: stdout, started: [...new Set(started)].sort() };
}

/**
 * The control: started by their bare names from the planted folder, the planted programs do run. Not with `--version`,
 * which node answers before it reads the hook.
 */
export async function startedByBareName(planted: Planted, path: string): Promise<string[]> {
  const script = `for (const name of ${JSON.stringify(NAMES)}) require('node:child_process').spawnSync(name, ['help'], { windowsHide: true });`;
  return (await runInPlanted(planted, path, ['-e', script])).started;
}

export { NAMES as PLANTED_NAMES };
