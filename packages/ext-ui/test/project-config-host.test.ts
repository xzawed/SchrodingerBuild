import { lstat, mkdir, mkdtemp, open, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';
import { encryptFile, encryptPath } from '@sbuild/crypto';
import { MAX_PROJECT_CONFIG_BYTES } from '@sbuild/ext-protocol';
import { readProjectConfigFile } from '../src/project-config-host.js';

const PROJECT = '0123abcd-4567-89ab-cdef-0123456789ab';
const OTHER = 'fedcba98-7654-4321-8fed-cba987654321';
const NAME_KEY = Buffer.alloc(32, 3);
const KEY_V1 = Buffer.alloc(32, 1);
const KEY_V2 = Buffer.alloc(32, 2);
const temps: string[] = [];

afterEach(async () => {
  for (const dir of temps.splice(0)) await rm(dir, { recursive: true, force: true });
});

async function clone(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'sbuild-ui-yml-'));
  temps.push(dir);
  return dir;
}

const ymlPath = (dir: string) => join(dir, encryptPath(NAME_KEY, 'schrodinger.yml'));

function sealed(text: string | Buffer, p: { key?: Buffer; version?: number; projectId?: string; relPath?: string } = {}): Buffer {
  return encryptFile({
    key: p.key ?? KEY_V2,
    projectId: p.projectId ?? PROJECT,
    dekVersion: p.version ?? 2,
    relPath: p.relPath ?? 'schrodinger.yml',
    plaintext: Buffer.isBuffer(text) ? text : Buffer.from(text, 'utf8'),
  });
}

function keys(available: Record<number, Buffer>) {
  return vi.fn(async (version: number) => available[version]);
}

const read = (clonePath: string, keyFor = keys({ 2: KEY_V2 }), fs?: Parameters<typeof readProjectConfigFile>[0]['fs']) =>
  readProjectConfigFile({ clonePath, projectId: PROJECT, nameKey: NAME_KEY, keyFor, fs });

test('no file → none', async () => {
  const dir = await clone();
  expect(await read(dir)).toEqual({ kind: 'none' });
});

test('a file sealed with the active version → ok with its values', async () => {
  const dir = await clone();
  await writeFile(ymlPath(dir), sealed('devImage: python\nignoredVault:\n  exclude: [secrets]\nextra: 1\n'));
  const keyFor = keys({ 2: KEY_V2 });
  expect(await read(dir, keyFor)).toEqual({
    kind: 'ok',
    config: { devImage: { kind: 'builtin', lang: 'python' }, ignoredExclude: ['secrets'], unknownKeys: 1, devTargetDeclared: false },
  });
  expect(keyFor).toHaveBeenCalledWith(2);
});

test('a file sealed with an older version asks keyFor for that version', async () => {
  const dir = await clone();
  await writeFile(ymlPath(dir), sealed('devImage: registry.example.com/team/dev:1\n', { key: KEY_V1, version: 1 }));
  const keyFor = keys({ 1: KEY_V1, 2: KEY_V2 });
  expect(await read(dir, keyFor)).toEqual({
    kind: 'ok',
    config: {
      devImage: { kind: 'image', ref: 'registry.example.com/team/dev:1' },
      ignoredExclude: [],
      unknownKeys: 0,
      devTargetDeclared: false,
    },
  });
  expect(keyFor).toHaveBeenCalledTimes(1);
  expect(keyFor).toHaveBeenCalledWith(1);
});

test('no key, tampered, another project, another path and plaintext → unreadable', async () => {
  const dir = await clone();
  await writeFile(ymlPath(dir), sealed('devImage: go\n', { key: KEY_V1, version: 1 }));
  expect(await read(dir, keys({ 2: KEY_V2 }))).toEqual({ kind: 'unreadable' });

  const tampered = sealed('devImage: go\n');
  tampered[tampered.length - 1]! ^= 1;
  await writeFile(ymlPath(dir), tampered);
  expect(await read(dir)).toEqual({ kind: 'unreadable' });

  const otherProject = vi.fn(async () => KEY_V2);
  await writeFile(ymlPath(dir), sealed('devImage: go\n', { projectId: OTHER }));
  expect(await read(dir, otherProject)).toEqual({ kind: 'unreadable' });
  expect(otherProject).not.toHaveBeenCalled();

  await writeFile(ymlPath(dir), sealed('devImage: go\n', { relPath: 'other.yml' }));
  expect(await read(dir)).toEqual({ kind: 'unreadable' });

  await writeFile(ymlPath(dir), 'devImage: go\n');
  expect(await read(dir)).toEqual({ kind: 'unreadable' });
});

test('an invalid file → invalid with the field only', async () => {
  const dir = await clone();
  await writeFile(ymlPath(dir), sealed('devImage: --privileged\n'));
  expect(await read(dir)).toEqual({ kind: 'invalid', field: 'devImage' });
  await writeFile(ymlPath(dir), sealed('a: [\n'));
  expect(await read(dir)).toEqual({ kind: 'invalid', field: 'yaml' });
});

test('plaintext over 64 KiB → invalid(size)', async () => {
  const dir = await clone();
  await writeFile(ymlPath(dir), sealed(`# ${'x'.repeat(MAX_PROJECT_CONFIG_BYTES)}\n`));
  expect(await read(dir)).toEqual({ kind: 'invalid', field: 'size' });
});

test('a file larger than the limit plus 1024 is not opened → invalid(size)', async () => {
  const dir = await clone();
  await writeFile(ymlPath(dir), Buffer.alloc(MAX_PROJECT_CONFIG_BYTES + 1025));
  const openSpy = vi.fn(open);
  expect(await read(dir, keys({}), { lstat, open: openSpy })).toEqual({ kind: 'invalid', field: 'size' });
  expect(openSpy).not.toHaveBeenCalled();

  const fakeLstat = vi.fn(async () => ({ isFile: () => true, size: MAX_PROJECT_CONFIG_BYTES + 1025 })) as unknown as typeof lstat;
  const neverOpen = vi.fn(open);
  expect(await read(dir, keys({}), { lstat: fakeLstat, open: neverOpen })).toEqual({ kind: 'invalid', field: 'size' });
  expect(neverOpen).not.toHaveBeenCalled();
});

test('a file that grew past the limit after lstat is cut off at the limit → invalid(size)', async () => {
  const dir = await clone();
  await writeFile(ymlPath(dir), Buffer.alloc(MAX_PROJECT_CONFIG_BYTES + 4096));
  const smallLstat = vi.fn(async () => ({ isFile: () => true, size: 10 })) as unknown as typeof lstat;
  expect(await read(dir, keys({}), { lstat: smallLstat, open })).toEqual({ kind: 'invalid', field: 'size' });
});

test('a folder at that path → unreadable', async () => {
  const dir = await clone();
  await mkdir(ymlPath(dir));
  expect(await read(dir)).toEqual({ kind: 'unreadable' });
});

test('the caller keeps its key buffers', async () => {
  const dir = await clone();
  await writeFile(ymlPath(dir), sealed('devImage: go\n'));
  const key = Buffer.from(KEY_V2);
  const nameKey = Buffer.from(NAME_KEY);
  await readProjectConfigFile({ clonePath: dir, projectId: PROJECT, nameKey, keyFor: async () => key });
  expect(key.equals(KEY_V2)).toBe(true);
  expect(nameKey.equals(NAME_KEY)).toBe(true);
});
