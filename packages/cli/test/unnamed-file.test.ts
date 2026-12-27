import { closeSync, existsSync, fstatSync, readdirSync, readFileSync, statSync, writeSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { openUnnamed, UnnamedFileError } from '../src/unnamed-file.js';
import { useTempDirs, win32 } from './helper-fixtures.js';

// Runs before every call the module makes on the file system, so a test sees what a kill there would leave.
const step = vi.hoisted(() => ({ before: undefined as ((name: string) => void) | undefined }));
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  const watched = (name: 'mkdtempSync' | 'openSync' | 'rmSync' | 'writeFileSync' | 'closeSync') => ({
    [name]: (...args: never[]) => {
      step.before?.(name);
      return (actual[name] as (...args: never[]) => unknown)(...args);
    },
  });
  return { ...actual, ...watched('mkdtempSync'), ...watched('openSync'), ...watched('rmSync'), ...watched('writeFileSync'), ...watched('closeSync') };
});

const tempDir = useTempDirs();
const TEXT = 'DB_PASSWORD=canary\n';

afterEach(() => {
  step.before = undefined;
});

// The CLI hands docker such a file on Linux and macOS only.
describe.skipIf(win32)('a file without a name', () => {
  test('its descriptor reads the text from the start and cannot write, and no name is left', async () => {
    const parent = await tempDir();

    const fd = openUnnamed(TEXT, [parent]);

    expect(readdirSync(parent)).toEqual([]);
    expect(fstatSync(fd).nlink).toBe(0);
    expect(() => writeSync(fd, 'x')).toThrow();
    // Through the descriptor's own offset, as macOS reads /dev/fd.
    expect(readFileSync(fd, 'utf8')).toBe(TEXT);
    closeSync(fd);
  });

  test('a stop between any two steps leaves at most an empty folder or an empty file that only the user can open', async () => {
    const parent = await tempDir();
    const seen: string[] = [];
    step.before = (name) => {
      const folders = readdirSync(parent).map((folder) => join(parent, folder));
      const files = folders.flatMap((folder) => readdirSync(folder).map((file) => join(folder, file)));
      const modes = [...folders, ...files].map((path) => (statSync(path).mode & 0o777).toString(8));
      seen.push([name, ...modes, ...files.map((file) => `${statSync(file).size} bytes`)].join(' '));
    };

    const fd = openUnnamed(TEXT, [parent]);

    step.before = undefined;
    closeSync(fd);
    // The text is written only once neither the folder nor the file has a name.
    expect(seen).toEqual([
      'mkdtempSync',
      'openSync 700',
      'openSync 700 600 0 bytes',
      'rmSync 700 600 0 bytes',
      'writeFileSync',
      'closeSync',
    ]);
  });

  test('a folder that is missing, is a file or is full is passed over and left as it was', async () => {
    const root = await tempDir();
    const [full, good] = [join(root, 'full'), join(root, 'good')];
    await Promise.all([mkdir(full), mkdir(good), writeFile(join(root, 'file'), '')]);
    let writes = 0;
    step.before = (name) => {
      if (name === 'writeFileSync' && writes++ === 0) throw Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' });
    };

    const fd = openUnnamed(TEXT, [join(root, 'missing'), join(root, 'file'), full, good]);

    step.before = undefined;
    expect(readFileSync(fd, 'utf8')).toBe(TEXT);
    closeSync(fd);
    expect(writes).toBe(2);
    expect([...readdirSync(full), ...readdirSync(good)]).toEqual([]);
  });

  test('it is kept in memory where the machine has /dev/shm, else in the temporary folder', () => {
    const fd = openUnnamed(TEXT);
    expect(fstatSync(fd).dev).toBe(statSync(existsSync('/dev/shm') ? '/dev/shm' : tmpdir()).dev);
    closeSync(fd);
  });
});

test('nowhere to write is one error without a path', async () => {
  const missing = join(await tempDir(), 'missing');
  expect(() => openUnnamed(TEXT, [missing])).toThrow(new UnnamedFileError());
  expect(new UnnamedFileError().message).toBe('the file could not be made');
});
