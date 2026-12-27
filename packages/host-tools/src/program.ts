import { accessSync, constants, existsSync, lstatSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, posix, resolve, win32, type PlatformPath } from 'node:path';

// git and docker are started by an absolute path found here, never by a bare name, so which program starts depends on
// the absolute entries of PATH only and not on the working directory.

export interface ProgramLookup {
  platform: NodeJS.Platform;
  /** The value of PATH. */
  path: string | undefined;
  /** Absolute folders whose programs are not taken, at any depth. */
  avoid?: readonly string[];
  /** The user's home folder. An avoided folder that holds it, as an avoided root does, stands for itself only. */
  home?: string;
  /** The real path of a folder: links, `subst` drives and 8.3 names followed. Undefined when it cannot be read. */
  realPath?(folder: string): string | undefined;
  /** Whether the program at this absolute path can be started. */
  isProgram(file: string): boolean;
}

/**
 * The folders PATH names. On Windows an entry may stand in quotation marks, and a `;` inside them is part of the name;
 * the marks themselves never are.
 */
function pathEntries(platform: NodeJS.Platform, path: string): string[] {
  if (platform !== 'win32') return path.split(':');
  return (path.match(/"[^"]*"[^;]*|[^;]+/g) ?? []).map((entry) => entry.replaceAll('"', ''));
}

/** Not relative to anything: on Windows `\folder` still depends on the current drive and `C:folder` on its folder. */
function isFullyAbsolute(platform: NodeJS.Platform, folder: string): boolean {
  if (platform !== 'win32') return folder.startsWith('/');
  return /^(?:[A-Za-z]:[\\/]|[\\/]{2}[^\\/]+[\\/]+[^\\/])/.test(folder);
}

/** `inner` is `folder` or lies inside it. Compared as text (without case on Windows). */
function holds(p: PlatformPath, folder: string, inner: string): boolean {
  const rel = p.relative(folder, inner);
  return rel !== '..' && !rel.startsWith(`..${p.sep}`) && !p.isAbsolute(rel);
}

function isAvoided(p: PlatformPath, entry: string, lookup: ProgramLookup): boolean {
  const real = (folder: string) => p.resolve(lookup.realPath?.(folder) ?? folder);
  // As written and as they really are: one folder can have several spellings, and a link inside an avoided folder
  // leads where that folder says.
  const either = (test: (folder: string, inner: string) => boolean, folder: string, inner: string) =>
    test(folder, inner) || test(real(folder), real(inner));
  const same = (folder: string, inner: string) => p.relative(folder, inner) === '';
  const inside = (folder: string, inner: string) => holds(p, folder, inner);
  return (lookup.avoid ?? []).some((folder) => {
    if (!either(inside, folder, entry)) return false;
    // The programs of the system and of the user are below a root and below the home folder.
    const wide = p.dirname(real(folder)) === real(folder) || (lookup.home !== undefined && either(inside, folder, lookup.home));
    return !wide || either(same, folder, entry);
  });
}

/**
 * The absolute path of `name` in the first folder of PATH that has it, as PATH spells it. Skipped: empty entries,
 * entries that are not fully absolute (`.`, an unexpanded `%VAR%`), and avoided folders. On Windows only `.com` and
 * `.exe` count, in that order, which is what Node can start without a shell.
 */
export function findProgram(name: string, lookup: ProgramLookup): string | undefined {
  const p = lookup.platform === 'win32' ? win32 : posix;
  const files = lookup.platform === 'win32' ? [`${name}.com`, `${name}.exe`] : [name];
  for (const entry of pathEntries(lookup.platform, lookup.path ?? '')) {
    if (!isFullyAbsolute(lookup.platform, entry)) continue;
    const found = files.map((file) => p.join(entry, file)).find((file) => lookup.isProgram(file));
    // Asked last: real paths are read only for a folder that has the program.
    if (found !== undefined && !isAvoided(p, entry, lookup)) return found;
  }
  return undefined;
}

/** A regular file, links followed, that this user may execute (Windows has no such permission to ask for). */
export function isProgramFile(file: string): boolean {
  try {
    if (statSync(file, { throwIfNoEntry: false })?.isFile() !== true) return false;
    if (process.platform !== 'win32') accessSync(file, constants.X_OK);
    return true;
  } catch {
    // A Windows app execution alias (WindowsApps) is a link that stat may not follow (EACCES), and it does start.
    if (process.platform !== 'win32') return false;
    try {
      return lstatSync(file).isSymbolicLink();
    } catch {
      return false;
    }
  }
}

/**
 * The folders whose programs a command working in `cwd` does not take: `cwd` and every folder upward with a `.git` entry
 * (a folder, or the file of a linked worktree or submodule). Not the nearest alone: git passes over a `.git` folder that
 * is no repository, and a submodule lies in another clone.
 */
export function workFolders(cwd: string): string[] {
  const start = resolve(cwd);
  const folders = [start];
  for (let dir = start; ; dir = resolve(dir, '..')) {
    if (dir !== start && existsSync(join(dir, '.git'))) folders.push(dir);
    if (resolve(dir, '..') === dir) return folders;
  }
}

function realFolder(folder: string): string | undefined {
  try {
    // The native one also writes out 8.3 names and follows `subst` drives.
    return realpathSync.native(folder);
  } catch {
    return undefined;
  }
}

/** The home folder, or undefined for a user without one. */
function homeFolder(): string | undefined {
  try {
    return homedir() || undefined;
  } catch {
    return undefined;
  }
}

/** The last hit per program name, with what it was looked up with. */
const found = new Map<string, { key: string; file: string }>();

/**
 * `findProgram` for this process: its platform and PATH. A hit is remembered and looked up again only when the file is
 * gone or PATH or the avoided folders changed; a miss is not remembered, so a program installed later is found.
 */
export function programPath(name: string, options: { avoid?: readonly string[] } = {}): string | undefined {
  const { avoid } = options;
  const key = JSON.stringify([process.env.PATH, avoid]);
  const last = found.get(name);
  if (last?.key === key && isProgramFile(last.file)) return last.file;
  const file = findProgram(name, { platform: process.platform, path: process.env.PATH, avoid, home: homeFolder(), realPath: realFolder, isProgram: isProgramFile });
  if (file === undefined) found.delete(name);
  else found.set(name, { key, file });
  return file;
}
