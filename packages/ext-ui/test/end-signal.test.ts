import { mkdir, mkdtemp, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';
import { isEndSignalName } from '@sbuild/ext-protocol';
import { newEndSignalName, raiseEndSignal } from '../src/end-signal.js';

const temps: string[] = [];
const temp = async () => {
  const dir = await mkdtemp(join(tmpdir(), 'sbuild-signal-'));
  temps.push(dir);
  return dir;
};
afterEach(async () => {
  for (const dir of temps.splice(0)) await rm(dir, { recursive: true, force: true });
});

const LINE = 'end: signal ';
/** What it logged once it was done. */
async function raise(outboxPath: string, name: string): Promise<string> {
  const lines: string[] = [];
  raiseEndSignal({ outboxPath, name, log: (line) => lines.push(line) });
  await vi.waitFor(() => expect(lines).toHaveLength(1));
  expect(lines[0].startsWith(LINE)).toBe(true);
  return lines[0].slice(LINE.length);
}

test('a name is an end signal name, no outbox entry id, and differs each time', () => {
  const names = Array.from({ length: 50 }, newEndSignalName);
  expect(new Set(names).size).toBe(50);
  for (const name of names) {
    expect(isEndSignalName(name)).toBe(true);
    expect(name).not.toMatch(/^[0-9a-f]{32}$/);
  }
});

test('raise makes one empty folder; once more it is there', async () => {
  const outbox = await temp();
  const name = newEndSignalName();
  expect(await raise(outbox, name)).toBe('made');
  expect(await readdir(outbox)).toEqual([name]);
  expect((await stat(join(outbox, name))).isDirectory()).toBe(true);
  expect(await readdir(join(outbox, name))).toEqual([]);
  expect(await raise(outbox, name)).toBe('there');
});

test('whatever is already at the name stays, and nothing appears outside the outbox', async () => {
  const outbox = await temp();
  const outside = await temp();
  const [asFile, asFolder, asLink] = [newEndSignalName(), newEndSignalName(), newEndSignalName()];
  await writeFile(join(outbox, asFile), 'kept');
  await mkdir(join(outbox, asFolder));
  await writeFile(join(outbox, asFolder, 'inside'), 'kept');
  // A junction on Windows, a symbolic link elsewhere; what it points at does not exist.
  await symlink(join(outside, 'missing'), join(outbox, asLink), 'junction');

  for (const name of [asFile, asFolder, asLink]) expect(await raise(outbox, name)).toBe('there');
  expect((await stat(join(outbox, asFile))).size).toBe(4);
  expect(await readdir(join(outbox, asFolder))).toEqual(['inside']);
  expect(await readdir(outside)).toEqual([]);
});

test('a missing outbox is failed, and is not made', async () => {
  const dir = await temp();
  expect(await raise(join(dir, 'outbox'), newEndSignalName())).toBe('failed');
  expect(await readdir(dir)).toEqual([]);
});

test('a name that is none reaches no folder', async () => {
  const dir = await temp();
  const outbox = join(dir, 'outbox');
  await mkdir(outbox);
  for (const name of ['../end-' + '0'.repeat(32), '', 'end-x']) expect(await raise(outbox, name)).toBe('failed');
  expect(await readdir(dir)).toEqual(['outbox']);
  expect(await readdir(outbox)).toEqual([]);
});

test('a mkdir that never returns holds nothing, and one that throws at once does not throw here', async () => {
  const lines: string[] = [];
  const name = newEndSignalName();
  const paths: string[] = [];
  raiseEndSignal({ outboxPath: 'o', name, log: (line) => lines.push(line), mkdir: (path) => (paths.push(path), new Promise(() => {})) });
  expect(paths).toEqual([join('o', name)]);
  expect(lines).toEqual([]);
  raiseEndSignal({
    outboxPath: 'o',
    name,
    log: (line) => lines.push(line),
    mkdir: () => {
      throw new Error(`EPERM: ${name}`);
    },
  });
  await vi.waitFor(() => expect(lines).toEqual(['end: signal failed']));
});
