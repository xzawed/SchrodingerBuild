import * as fsp from 'node:fs/promises';
import { mkdir, mkdtemp, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { EDITOR_CONFIG_ENTRIES, asksAboutEditorConfig, editorConfigText, lookForEditorConfig } from '../src/editor-config-check.js';
import { BUTTONS, MESSAGE_IDS } from '../src/prompt-ids.js';

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return { ...actual, readdir: vi.fn(actual.readdir) };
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
    expect([...EDITOR_CONFIG_ENTRIES]).toEqual(['.vscode', '.cursor', '.claude', '.devcontainer', '.devcontainer.json']);
    const digests = new Set<string>();
    for (const name of EDITOR_CONFIG_ENTRIES) {
      const root = await clone();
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
    let calls = 0;
    const now = () => (calls++ === 0 ? 0 : 1_000_000);
    expect(await lookForEditorConfig(root, { deadlineMs: 10, now })).toEqual({ present: true, digest: undefined });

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

test('asks until this content was confirmed, and always when the content is not known', () => {
  const D = (c: string) => c.repeat(64);
  expect(asksAboutEditorConfig({ present: false }, undefined)).toBe(false);
  expect(asksAboutEditorConfig({ present: true, digest: D('a') }, undefined)).toBe(true);
  expect(asksAboutEditorConfig({ present: true, digest: D('a') }, D('a'))).toBe(false);
  expect(asksAboutEditorConfig({ present: true, digest: D('b') }, D('a'))).toBe(true);
  expect(asksAboutEditorConfig({ present: true, digest: undefined }, undefined)).toBe(true);
  expect(asksAboutEditorConfig({ present: true, digest: undefined }, D('a'))).toBe(true);
  for (const bad of [true, 1, null, {}]) expect(asksAboutEditorConfig({ present: true, digest: D('a') }, bad)).toBe(true);
});

test('the notice is registered and names nothing from the clone', () => {
  expect(MESSAGE_IDS as readonly string[]).toContain('cloneEditorConfig');
  expect(BUTTONS.cloneEditorConfig).toEqual({ confirm: '확인함' });
  for (const text of [editorConfigText(true), editorConfigText(false)]) {
    for (const name of [...EDITOR_CONFIG_ENTRIES, 'tasks.json', 'settings.json']) expect(text).not.toContain(name);
  }
  // Only content that was read in full can be confirmed.
  expect(editorConfigText(true)).toContain('확인하면 내용이 바뀔 때 다시 알립니다.');
  expect(editorConfigText(false)).toContain('열 때마다 알립니다');
});
