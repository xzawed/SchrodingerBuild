import * as fsp from 'node:fs/promises';
import { mkdir, mkdtemp, rename, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { EDITOR_CONFIG_ENTRIES, asksAboutEditorConfig, editorConfigText, lookForEditorConfig } from '../src/editor-config-check.js';
import { BUTTONS, MESSAGE_IDS } from '../src/prompt-ids.js';

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return { ...actual, lstat: vi.fn(actual.lstat), readdir: vi.fn(actual.readdir) };
});

// Editor configuration in the root of a protected clone, looked at when the local window opens.

const dirs: string[] = [];
afterEach(async () => {
  for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true });
});

/** A clone with ciphertext-looking entries, a `.git` folder and a plaintext file no editor follows. */
async function clone(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'sbuild-editor-config-'));
  dirs.push(root);
  await mkdir(join(root, '.git'));
  await writeFile(join(root, '.git', 'config'), '[core]\n');
  await mkdir(join(root, 'b'.repeat(28)));
  await writeFile(join(root, 'b'.repeat(28), 'c'.repeat(28)), 'ciphertext');
  await writeFile(join(root, 'README.md'), 'plaintext a member put here');
  return root;
}

const look = (root: string) => lookForEditorConfig(root, { deadlineMs: 30_000 });
async function digest(root: string): Promise<string> {
  const seen = await look(root);
  if (!seen.present || seen.digest === undefined) throw new Error('no digest');
  return seen.digest;
}

describe('lookForEditorConfig', () => {
  test('a clone without editor configuration has none, whatever else it holds', async () => {
    const root = await clone();
    expect(await look(root)).toEqual({ present: false });
    // Only the root counts: that is where the editor opened the folder. The clone check covers the rest.
    await mkdir(join(root, 'b'.repeat(28), '.vscode'));
    await writeFile(join(root, 'b'.repeat(28), '.vscode', 'settings.json'), '{}');
    expect(await look(root)).toEqual({ present: false });
  });

  test('every entry of the list is found, as a folder or a file', async () => {
    expect([...EDITOR_CONFIG_ENTRIES]).toEqual([
      '.vscode',
      '.cursor',
      '.claude/settings.json',
      '.claude/settings.local.json',
      '.github/hooks',
      '.devcontainer',
      '.devcontainer.json',
    ]);
    const digests = new Set<string>();
    for (const name of EDITOR_CONFIG_ENTRIES) {
      const root = await clone();
      await mkdir(dirname(join(root, name)), { recursive: true });
      if (name.endsWith('.json')) await writeFile(join(root, name), '{}');
      else {
        await mkdir(join(root, name));
        await writeFile(join(root, name, 'settings.json'), '{}');
      }
      const d = await digest(root);
      expect(d).toMatch(/^[0-9a-f]{64}$/);
      digests.add(d);
    }
    expect(digests.size).toBe(EDITOR_CONFIG_ENTRIES.length);
  });

  test('the digest follows the content of the entries and nothing else in the clone', async () => {
    const root = await clone();
    await mkdir(join(root, '.vscode'));
    await writeFile(join(root, '.vscode', 'settings.json'), '{"a":1}');
    const first = await digest(root);
    expect(await digest(root)).toBe(first);

    await writeFile(join(root, 'README.md'), 'changed');
    await writeFile(join(root, 'notes.txt'), 'new');
    await writeFile(join(root, 'b'.repeat(28), 'd'.repeat(28)), 'ciphertext');
    expect(await digest(root)).toBe(first);

    await writeFile(join(root, '.vscode', 'settings.json'), '{"a":2}');
    const changed = await digest(root);
    expect(changed).not.toBe(first);

    // Under an encrypted-looking name too: everything below the entry counts.
    await mkdir(join(root, '.vscode', 'e'.repeat(28)));
    await writeFile(join(root, '.vscode', 'e'.repeat(28), 'f'.repeat(28)), 'x');
    const deeper = await digest(root);
    expect(deeper).not.toBe(changed);

    await mkdir(join(root, '.cursor'));
    expect(await digest(root)).not.toBe(deeper);
  });

  test('only the settings files of .claude and the hooks of .github count, not what else is there', async () => {
    const root = await clone();
    await mkdir(join(root, '.claude', 'skills'), { recursive: true });
    await writeFile(join(root, '.claude', 'skills', 'settings.json'), '{}');
    await writeFile(join(root, '.claude', 'CLAUDE.md'), 'notes');
    await mkdir(join(root, '.github', 'workflows'), { recursive: true });
    await writeFile(join(root, '.github', 'workflows', 'ci.yml'), 'on: push');
    expect(await look(root)).toEqual({ present: false });

    await writeFile(join(root, '.claude', 'settings.json'), '{"a":1}');
    const first = await digest(root);
    await writeFile(join(root, '.claude', 'CLAUDE.md'), 'other notes');
    await writeFile(join(root, '.github', 'workflows', 'ci.yml'), 'on: pull_request');
    await rm(join(root, '.github'), { recursive: true });
    expect(await digest(root)).toBe(first);
    await writeFile(join(root, '.claude', 'settings.json'), '{"a":2}');
    expect(await digest(root)).not.toBe(first);
  });

  test('a listed file under a linked folder is found, and the folder link is what is recorded', async () => {
    const root = await clone();
    const outside = await mkdtemp(join(tmpdir(), 'sbuild-editor-config-out-'));
    dirs.push(outside);
    await writeFile(join(outside, 'settings.json'), 'first');
    await symlink(outside, join(root, '.claude'), 'junction');
    const before = await digest(root);
    await writeFile(join(outside, 'settings.json'), 'second');
    expect(await digest(root)).toBe(before);
    await unlink(join(root, '.claude'));
    expect(await look(root)).toEqual({ present: false });
  });

  // A file system can take two spellings for one name that lower case does not make equal.
  test('an entry that is there but is not in the listing counts as unknown content', async () => {
    const root = await clone();
    await mkdir(join(root, '.vscode'));
    const actual = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
    vi.mocked(fsp.readdir).mockImplementation((async (p: string, o: never) =>
      ((await actual.readdir(p, o)) as unknown as Array<{ name: string }>).filter((e) => e.name !== '.vscode')) as never);
    try {
      expect(await look(root)).toEqual({ present: true, digest: undefined });
    } finally {
      vi.mocked(fsp.readdir).mockImplementation(actual.readdir as never);
    }
  });

  test('a read that never answers does not hold the look past its limit', async () => {
    const root = await clone();
    await mkdir(join(root, '.vscode'));
    const actual = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
    /** The look with `read` never answering: the clock moves to the limit once it was called, however long that took. */
    const lookUntilLimit = async (read: 'readdir' | 'lstat') => {
      const called = new Promise<void>((resolve) => {
        vi.mocked(fsp[read]).mockImplementation((() => (resolve(), new Promise(() => {}))) as never);
      });
      const looking = lookForEditorConfig(root, { deadlineMs: 200 });
      await called;
      vi.advanceTimersByTime(200);
      return looking;
    };
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      expect(await lookUntilLimit('readdir')).toEqual({ present: true, digest: undefined });
      // Not even the names are known: nothing to say.
      expect(await lookUntilLimit('lstat')).toEqual({ present: false });
    } finally {
      vi.useRealTimers();
      vi.mocked(fsp.readdir).mockImplementation(actual.readdir as never);
      vi.mocked(fsp.lstat).mockImplementation(actual.lstat as never);
    }
  });

  test('another case of the name counts where the file system folds case', async () => {
    const root = await clone();
    await mkdir(join(root, '.VSCode'));
    await writeFile(join(root, '.VSCode', 'settings.json'), '{}');
    const folds = await fsp.lstat(join(root, '.vscode')).then(
      () => true,
      () => false,
    );
    const seen = await look(root);
    if (folds) expect(seen).toMatchObject({ present: true, digest: expect.stringMatching(/^[0-9a-f]{64}$/) });
    else expect(seen).toEqual({ present: false });
  });

  test('a link is recorded, never followed', async () => {
    const root = await clone();
    const outside = await mkdtemp(join(tmpdir(), 'sbuild-editor-config-out-'));
    dirs.push(outside);
    await writeFile(join(outside, 'settings.json'), 'first');
    // A junction needs no privilege on Windows; elsewhere the type is ignored.
    await symlink(outside, join(root, '.vscode'), 'junction');
    const before = await digest(root);
    vi.mocked(fsp.readdir).mockClear();
    await writeFile(join(outside, 'settings.json'), 'second');
    expect(await digest(root)).toBe(before);
    for (const [path] of vi.mocked(fsp.readdir).mock.calls) expect(String(path)).toBe(root);
  });

  test('a look that is cut short still says the configuration is there, without a digest', async () => {
    const root = await clone();
    await mkdir(join(root, '.vscode'));
    await writeFile(join(root, '.vscode', 'tasks.json'), '{}');
    // The scan's clock is past the limit, the timer is far from it: the names were looked up, however long that took.
    let calls = 0;
    const now = () => (calls++ === 0 ? 0 : 1_000_000);
    expect(await lookForEditorConfig(root, { deadlineMs: 30_000, now })).toEqual({ present: true, digest: undefined });

    const actual = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
    vi.mocked(fsp.readdir).mockImplementation(((p: string, o: never) =>
      String(p).endsWith('.vscode') ? Promise.reject(Object.assign(new Error('denied'), { code: 'EACCES' })) : actual.readdir(p, o)) as never);
    try {
      expect(await look(root)).toEqual({ present: true, digest: undefined });
    } finally {
      vi.mocked(fsp.readdir).mockImplementation(actual.readdir as never);
    }
  });

  test('a clone folder that is gone has no configuration', async () => {
    const root = await clone();
    await mkdir(join(root, '.vscode'));
    await rename(root, `${root}-moved`);
    dirs.push(`${root}-moved`);
    expect(await look(root)).toEqual({ present: false });
  });
});

test('asks until this content was confirmed, and once per editor start when the content is not known', () => {
  const D = (c: string) => c.repeat(64);
  const asks = (look: Parameters<typeof asksAboutEditorConfig>[0], seen: unknown, unreadRun?: unknown) =>
    asksAboutEditorConfig(look, { seen, unreadRun, editorRun: '4321' });
  expect(asks({ present: false }, undefined)).toBe(false);
  expect(asks({ present: true, digest: D('a') }, undefined)).toBe(true);
  expect(asks({ present: true, digest: D('a') }, D('a'))).toBe(false);
  expect(asks({ present: true, digest: D('b') }, D('a'))).toBe(true);
  for (const bad of [true, 1, null, {}]) expect(asks({ present: true, digest: D('a') }, bad)).toBe(true);
  // What the user closed for unknown content says nothing about content that was read.
  expect(asks({ present: true, digest: D('a') }, undefined, '4321')).toBe(true);

  const unknown = { present: true, digest: undefined } as const;
  expect(asks(unknown, undefined)).toBe(true);
  expect(asks(unknown, D('a'))).toBe(true);
  expect(asks(unknown, undefined, '4321')).toBe(false);
  for (const other of ['1234', 4321, true, null, {}]) expect(asks(unknown, undefined, other)).toBe(true);
});

test('the notice is registered and names nothing from the clone', () => {
  expect(MESSAGE_IDS as readonly string[]).toContain('cloneEditorConfig');
  expect(BUTTONS.cloneEditorConfig).toEqual({ confirm: '확인함' });
  for (const text of [editorConfigText(true), editorConfigText(false)]) {
    for (const name of [...EDITOR_CONFIG_ENTRIES, '.claude', '.github', 'tasks.json', 'settings.json']) expect(text).not.toContain(name);
  }
  // Only content that was read in full can be confirmed.
  expect(editorConfigText(true)).toContain('확인하면 내용이 바뀔 때 다시 알립니다.');
  expect(editorConfigText(false)).toContain('편집기를 다시 시작한 뒤에 다시 알립니다');
});
