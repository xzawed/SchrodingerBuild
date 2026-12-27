import { chmod, link, lstat, mkdir, mkdtemp, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join, win32 } from 'node:path';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { findProgram, isProgramFile, programPath, workFolders, type ProgramLookup } from '../src/program.js';

const windows = process.platform === 'win32';
const temps: string[] = [];

afterEach(async () => {
  vi.unstubAllEnvs();
  for (const dir of temps.splice(0)) await rm(dir, { recursive: true, force: true });
});

async function tempDir(): Promise<string> {
  // The real path: a macOS temp folder is behind a link, which `process.cwd()` never is.
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'sbuild-host-tools-')));
  temps.push(dir);
  return dir;
}

/** A lookup over made-up files; `seen` lists every file that was asked for. */
function lookup(platform: 'win32' | 'linux', path: string | undefined, files: string[], more: Partial<ProgramLookup> = {}) {
  const seen: string[] = [];
  const isProgram = (file: string) => {
    seen.push(file);
    return files.includes(file);
  };
  return { find: (name: string) => findProgram(name, { platform, path, isProgram, ...more }), seen };
}

describe('findProgram on Windows', () => {
  test('takes the first folder of PATH that has the program, .com before .exe', () => {
    const files = ['C:\\one\\git.exe', 'C:\\two\\git.com', 'C:\\two\\git.exe', 'C:\\three\\docker.com', 'C:\\three\\docker.exe'];
    const l = lookup('win32', 'C:\\none;C:\\one;C:\\two;C:\\three', files);
    expect(l.find('git')).toBe('C:\\one\\git.exe');
    expect(l.find('docker')).toBe('C:\\three\\docker.com');
    expect(l.find('go')).toBeUndefined();
  });

  test('tries nothing but .com and .exe: Node cannot start a batch file', () => {
    const l = lookup('win32', 'C:\\bin', ['C:\\bin\\git', 'C:\\bin\\git.cmd', 'C:\\bin\\git.bat']);
    expect(l.find('git')).toBeUndefined();
    expect(l.seen).toEqual(['C:\\bin\\git.com', 'C:\\bin\\git.exe']);
  });

  test.each(['', '.', '..', 'bin', '.\\bin', '\\bin', '/bin', 'C:', 'C:bin', '%USERPROFILE%\\bin', '\\\\', '\\\\server', '"."', '""', ' '])(
    'skips the entry %j, which is empty or not fully absolute',
    (entry) => {
      const l = lookup('win32', `${entry};C:\\Git\\cmd`, ['C:\\Git\\cmd\\git.exe']);
      expect(l.find('git')).toBe('C:\\Git\\cmd\\git.exe');
      expect(l.seen).toEqual(['C:\\Git\\cmd\\git.com', 'C:\\Git\\cmd\\git.exe']);
    },
  );

  test.each([
    ['C:\\Git\\cmd', 'C:\\Git\\cmd\\git.exe'],
    ['C:/Git/cmd/', 'C:\\Git\\cmd\\git.exe'],
    ['d:\\', 'd:\\git.exe'],
    ['\\\\server\\tools\\bin', '\\\\server\\tools\\bin\\git.exe'],
    ['"C:\\Program Files\\Git\\cmd"', 'C:\\Program Files\\Git\\cmd\\git.exe'],
    ['"C:\\a;b\\bin"', 'C:\\a;b\\bin\\git.exe'],
    // A quotation mark is never part of a Windows name; a stray one does not take the entries after it.
    ['C:\\stray"', 'C:\\stray\\git.exe'],
    ['"C:\\open', 'C:\\open\\git.exe'],
  ])('takes the entry %s', (entry, file) => {
    expect(lookup('win32', `C:\\none;${entry};C:\\last`, [file, 'C:\\last\\docker.exe']).find('git')).toBe(file);
    expect(lookup('win32', `C:\\none;${entry};C:\\last`, [file, 'C:\\last\\docker.exe']).find('docker')).toBe('C:\\last\\docker.exe');
  });

  test('without PATH there is no program', () => {
    expect(lookup('win32', undefined, []).find('git')).toBeUndefined();
    expect(lookup('win32', '', []).find('git')).toBeUndefined();
  });

  test('skips an avoided folder and what is inside it, in any case and spelling', () => {
    const files = ['C:\\Work\\clone\\git.exe', 'C:\\Work\\clone\\tools\\git.exe', 'C:\\Work\\clone-2\\git.exe'];
    for (const entry of ['C:\\Work\\clone', 'c:\\work\\CLONE\\', 'C:/Work/clone/tools', 'C:\\Work\\x\\..\\clone\\tools', '"C:\\Work\\clone"']) {
      const l = lookup('win32', `${entry};C:\\Work\\clone-2`, files, { avoid: ['C:\\Work\\clone'] });
      expect(l.find('git'), entry).toBe('C:\\Work\\clone-2\\git.exe');
    }
    // A folder whose name only starts with dots is inside, too.
    expect(lookup('win32', 'C:\\Work\\clone\\..x', ['C:\\Work\\clone\\..x\\git.exe'], { avoid: ['C:\\Work\\clone'] }).find('git')).toBeUndefined();
    // Another drive or share is not.
    expect(lookup('win32', 'D:\\Work\\clone', ['D:\\Work\\clone\\git.exe'], { avoid: ['C:\\Work\\clone', '\\\\s\\t'] }).find('git')).toBe('D:\\Work\\clone\\git.exe');
  });

  test('an avoided root or folder around the home folder is only itself', () => {
    const files = ['C:\\git.exe', 'C:\\Users\\u\\git.exe', 'C:\\Users\\u\\bin\\git.exe', 'C:\\Git\\cmd\\git.exe'];
    const home = 'C:\\Users\\u';
    expect(lookup('win32', 'C:\\;C:\\Git\\cmd', files, { avoid: ['C:\\'] }).find('git')).toBe('C:\\Git\\cmd\\git.exe');
    expect(lookup('win32', '\\\\s\\t;C:\\Git\\cmd', ['\\\\s\\t\\git.exe', ...files], { avoid: ['\\\\s\\t\\'] }).find('git')).toBe('C:\\Git\\cmd\\git.exe');
    for (const avoid of ['C:\\Users\\u', 'c:\\users\\U\\', 'C:\\Users']) {
      expect(lookup('win32', 'C:\\Users\\u\\bin', files, { avoid: [avoid], home }).find('git'), avoid).toBe('C:\\Users\\u\\bin\\git.exe');
    }
    expect(lookup('win32', 'C:\\Users\\u', files, { avoid: [home], home }).find('git')).toBeUndefined();
    // A folder inside the home folder is avoided with everything in it.
    expect(lookup('win32', 'C:\\Users\\u\\bin', files, { avoid: ['C:\\Users\\u\\bin'], home }).find('git')).toBeUndefined();
  });
});

test('an avoided folder is known by its real path too, however PATH or the caller spells it', () => {
  // S: is a `subst` drive on the clone, C:\\Work\\link a junction to it, LONGNA~1 the 8.3 name of its parent.
  const real: Record<string, string> = {
    'S:\\': 'C:\\Long name\\clone',
    'S:\\tools': 'C:\\Long name\\clone\\tools',
    'C:\\Work\\link': 'C:\\Long name\\clone',
    'C:\\LONGNA~1\\clone': 'C:\\Long name\\clone',
    'C:\\Long name\\clone\\out': 'C:\\Elsewhere',
    'C:\\H': 'C:\\Users',
  };
  const realPath = (folder: string) => real[folder];
  const spelled = ['S:\\', 'S:\\tools', 'C:\\Work\\link', 'C:\\LONGNA~1\\clone', 'C:\\Long name\\clone'];
  const good = 'C:\\Git\\cmd\\git.exe';
  const find = (entry: string, avoid: string, home?: string) =>
    lookup('win32', `${entry};C:\\Git\\cmd`, [win32.join(entry, 'git.exe'), good], { avoid: [avoid], home, realPath }).find('git');
  for (const avoid of spelled.filter((folder) => folder !== 'S:\\tools')) {
    for (const entry of spelled) expect(find(entry, avoid), `${entry} from ${avoid}`).toBe(good);
  }
  // Inside the clone as it is written, wherever the link there leads: what it leads to is the clone's word.
  expect(find('C:\\Long name\\clone\\out', 'C:\\Long name\\clone')).toBe(good);
  // A folder around the home folder still stands for itself only.
  expect(find('C:\\Users\\u\\bin', 'C:\\H', 'C:\\Users\\u')).toBe('C:\\Users\\u\\bin\\git.exe');
  // An entry that is in the clone as it is written is not looked into: it may be a link to a share that does not answer.
  const l = lookup('win32', 'C:\\Long name\\clone\\out', ['C:\\Long name\\clone\\out\\git.exe'], { avoid: ['C:\\Long name\\clone'], realPath });
  expect(l.find('git')).toBeUndefined();
  expect(l.seen).toEqual([]);
  // No real path (it could not be read): the text decides.
  expect(find('C:\\Other', 'C:\\Long name\\clone')).toBe('C:\\Other\\git.exe');
});

describe('findProgram elsewhere', () => {
  test('takes the bare name from the first folder that has it', () => {
    const l = lookup('linux', '/none:/usr/local/bin:/usr/bin', ['/usr/bin/git', '/usr/local/bin/git', '/usr/bin/docker', '/usr/bin/go.exe']);
    expect(l.find('git')).toBe('/usr/local/bin/git');
    expect(l.find('docker')).toBe('/usr/bin/docker');
    expect(l.find('go')).toBeUndefined();
  });

  test.each(['', '.', './bin', '../bin', 'bin', '~/bin', '"/opt/bin"', 'C:\\bin'])('skips the entry %j, which is empty or relative', (entry) => {
    const l = lookup('linux', `${entry}:/usr/bin:${entry}`, ['/usr/bin/git']);
    expect(l.find('git')).toBe('/usr/bin/git');
    expect(l.seen).toEqual(['/usr/bin/git']);
    expect(l.find('docker')).toBeUndefined();
    expect(l.seen).toEqual(['/usr/bin/git', '/usr/bin/docker']);
  });

  test('skips an avoided folder and what is inside it; a root or a folder around the home folder is only itself', () => {
    const files = ['/work/clone/git', '/work/clone/tools/git', '/work/clone-2/git', '/git', '/home/u/bin/git'];
    const find = (path: string, avoid: string[]) => lookup('linux', path, files, { avoid, home: '/home/u' }).find('git');
    expect(find('/work/clone:/work/clone/tools:/work/x/../clone:/work/clone-2', ['/work/clone'])).toBe('/work/clone-2/git');
    expect(find('/:/work/clone', ['/'])).toBe('/work/clone/git');
    expect(find('/home/u/bin', ['/home/u'])).toBe('/home/u/bin/git');
    expect(find('/home/u/bin', ['/home/u/bin'])).toBeUndefined();
  });
});

test('workFolders are the folder itself and every folder upward with a .git entry', async () => {
  const root = await tempDir();
  const clone = join(root, 'clone');
  await mkdir(join(clone, '.git'), { recursive: true });
  await mkdir(join(clone, 'a', 'b'), { recursive: true });
  // A linked worktree and a submodule have a .git file.
  await mkdir(join(clone, 'sub', 'c'), { recursive: true });
  await writeFile(join(clone, 'sub', '.git'), 'gitdir: elsewhere');

  // The temp folder may itself be inside a repository.
  const [itself, ...outside] = workFolders(root);
  expect(itself).toBe(root);
  for (const folder of outside) await expect(lstat(join(folder, '.git'))).resolves.toBeDefined();
  expect(workFolders(clone)).toEqual([clone, ...outside]);
  expect(workFolders(join(clone, 'a', 'b'))).toEqual([join(clone, 'a', 'b'), clone, ...outside]);
  // git passes over a .git folder that is not a repository and works in the clone above, so that one counts too.
  expect(workFolders(join(clone, 'sub', 'c'))).toEqual([join(clone, 'sub', 'c'), join(clone, 'sub'), clone, ...outside]);
});

describe('programPath', () => {
  const file = (dir: string) => join(dir, windows ? 'sbuild-tool.exe' : 'sbuild-tool');
  async function tool(dir: string): Promise<string> {
    await writeFile(file(dir), '');
    await chmod(file(dir), 0o755);
    return file(dir);
  }

  test('looks the program up in PATH and gives the path as it is there', async () => {
    const [one, two] = [await tempDir(), await tempDir()];
    await tool(two);
    vi.stubEnv('PATH', ['.', one, two].join(delimiter));
    expect(programPath('sbuild-tool')).toBe(file(two));
    expect(programPath('sbuild-tool', { avoid: [two] })).toBeUndefined();
    expect(programPath('sbuild-no-such-tool')).toBeUndefined();
  });

  test('a folder link to the avoided folder is not another folder', async () => {
    const root = await tempDir();
    const clone = join(root, 'clone');
    const alias = join(root, 'alias');
    await mkdir(join(clone, 'tools'), { recursive: true });
    await symlink(clone, alias, windows ? 'junction' : 'dir');
    for (const dir of [clone, join(clone, 'tools')]) await tool(dir);
    vi.stubEnv('PATH', [alias, join(alias, 'tools')].join(delimiter));

    expect(programPath('sbuild-tool', { avoid: [clone] })).toBeUndefined();
    expect(programPath('sbuild-tool')).toBe(file(alias));
  });

  test('a remembered path is checked again, and a miss is not remembered', async () => {
    const [one, two] = [await tempDir(), await tempDir()];
    vi.stubEnv('PATH', [one, two].join(delimiter));
    expect(programPath('sbuild-tool')).toBeUndefined();
    await tool(two);
    expect(programPath('sbuild-tool')).toBe(file(two));
    // Remembered: a program that appears earlier in PATH does not replace it while it is there.
    await tool(one);
    expect(programPath('sbuild-tool')).toBe(file(two));
    await rm(file(two));
    expect(programPath('sbuild-tool')).toBe(file(one));
    await rm(file(one));
    expect(programPath('sbuild-tool')).toBeUndefined();
  });

  test('another PATH or another avoided folder is another lookup', async () => {
    const [one, two] = [await tempDir(), await tempDir()];
    await tool(one);
    await tool(two);
    vi.stubEnv('PATH', [one, two].join(delimiter));
    expect(programPath('sbuild-tool')).toBe(file(one));
    expect(programPath('sbuild-tool', { avoid: [one] })).toBe(file(two));
    expect(programPath('sbuild-tool')).toBe(file(one));
    vi.stubEnv('PATH', two);
    expect(programPath('sbuild-tool')).toBe(file(two));
  });
});

describe('isProgramFile', () => {
  test('a file is one, a folder and a missing path are not', async () => {
    const dir = await tempDir();
    const file = join(dir, 'tool.exe');
    await writeFile(file, '');
    await chmod(file, 0o755);
    await mkdir(join(dir, 'folder.exe'));
    expect(isProgramFile(file)).toBe(true);
    expect(isProgramFile(join(dir, 'folder.exe'))).toBe(false);
    expect(isProgramFile(join(dir, 'missing.exe'))).toBe(false);
    expect(isProgramFile(join(file, 'below'))).toBe(false);
  });

  test.runIf(windows)('a junction to nothing or to a folder is not one', async () => {
    const dir = await tempDir();
    await symlink(join(dir, 'missing'), join(dir, 'nowhere.exe'), 'junction');
    await symlink(dir, join(dir, 'folder.exe'), 'junction');
    expect(isProgramFile(join(dir, 'nowhere.exe'))).toBe(false);
    expect(isProgramFile(join(dir, 'folder.exe'))).toBe(false);
  });

  test.runIf(windows)('an app execution alias, which stat cannot read, is one', async (ctx) => {
    const aliases = join(process.env.LOCALAPPDATA ?? '', 'Microsoft', 'WindowsApps');
    const names = (await readdir(aliases).catch(() => [])).filter((name) => name.toLowerCase().endsWith('.exe'));
    if (names.length === 0) ctx.skip('no app execution alias on this PC');
    expect(names.filter((name) => !isProgramFile(join(aliases, name)))).toEqual([]);
  });

  test.skipIf(windows)('links are followed, and a file this user may not execute is not one', async () => {
    const dir = await tempDir();
    const file = join(dir, 'tool');
    await writeFile(file, '#!/bin/sh\n');
    await chmod(file, 0o644);
    expect(isProgramFile(file)).toBe(false);
    await chmod(file, 0o755);
    expect(isProgramFile(file)).toBe(true);
    await link(file, join(dir, 'hard'));
    await symlink(file, join(dir, 'soft'));
    await symlink(join(dir, 'missing'), join(dir, 'broken'));
    await symlink(dir, join(dir, 'folder'));
    expect(['hard', 'soft', 'broken', 'folder'].map((name) => isProgramFile(join(dir, name)))).toEqual([true, true, false, false]);
  });
});
