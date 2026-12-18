import { lstat, mkdir, mkdtemp, open, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';
import { encryptFile, encryptPath } from '@sbuild/crypto';
import { MAX_PROJECT_CONFIG_BYTES } from '@sbuild/ext-protocol';
import { MAX_TARGET_DOCKERFILE_BYTES, readProjectConfigFile } from '../src/project-config-host.js';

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

const read = (
  clonePath: string,
  keyFor = keys({ 2: KEY_V2 }),
  fs?: Parameters<typeof readProjectConfigFile>[0]['fs'],
  withTarget?: boolean,
) => readProjectConfigFile({ clonePath, projectId: PROJECT, nameKey: NAME_KEY, keyFor, fs, ...(withTarget === undefined ? {} : { withTarget }) });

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
  expect(await read(dir)).toEqual({ kind: 'invalid', field: 'devImage', devTargetDeclared: false });
  await writeFile(ymlPath(dir), sealed('a: [\n'));
  expect(await read(dir)).toEqual({ kind: 'invalid', field: 'yaml', devTargetDeclared: false });
});

test('plaintext over 64 KiB → invalid(size)', async () => {
  const dir = await clone();
  await writeFile(ymlPath(dir), sealed(`# ${'x'.repeat(MAX_PROJECT_CONFIG_BYTES)}\n`));
  expect(await read(dir)).toEqual({ kind: 'invalid', field: 'size', devTargetDeclared: false });
});

test('a file larger than the limit plus 1024 is not opened → invalid(size)', async () => {
  const dir = await clone();
  await writeFile(ymlPath(dir), Buffer.alloc(MAX_PROJECT_CONFIG_BYTES + 1025));
  const openSpy = vi.fn(open);
  expect(await read(dir, keys({}), { lstat, open: openSpy })).toEqual({ kind: 'invalid', field: 'size', devTargetDeclared: false });
  expect(openSpy).not.toHaveBeenCalled();

  const fakeLstat = vi.fn(async () => ({ isFile: () => true, size: MAX_PROJECT_CONFIG_BYTES + 1025 })) as unknown as typeof lstat;
  const neverOpen = vi.fn(open);
  expect(await read(dir, keys({}), { lstat: fakeLstat, open: neverOpen })).toEqual({ kind: 'invalid', field: 'size', devTargetDeclared: false });
  expect(neverOpen).not.toHaveBeenCalled();
});

test('a file that grew past the limit after lstat is cut off at the limit → invalid(size)', async () => {
  const dir = await clone();
  await writeFile(ymlPath(dir), Buffer.alloc(MAX_PROJECT_CONFIG_BYTES + 4096));
  const smallLstat = vi.fn(async () => ({ isFile: () => true, size: 10 })) as unknown as typeof lstat;
  expect(await read(dir, keys({}), { lstat: smallLstat, open })).toEqual({ kind: 'invalid', field: 'size', devTargetDeclared: false });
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

// M13 Task 6 (design 5.2, 5.3 steps 1–2): with dev.target the chosen target and its build Dockerfile are read from the
// clone in memory, with the same session keys.
const DOCKERFILE = 'FROM debian:bookworm\nRUN apt-get update\n';
const targetYml = (dir: string, extra = '') => `devImage: go
dev:
  target: api
targets:
  api:
${dir === '' ? '' : `    dir: ${dir}\n`}    build:
      dockerfile: build.Dockerfile
      command: [go, build]
      artifacts: [bin]
    run:
      dockerfile: run.Dockerfile
      command: [./api]
${extra}`;

/** Seals `text` at the repository path `rel`, creating the encrypted folders on the way. */
async function put(dir: string, rel: string, data: Buffer): Promise<string> {
  const segments = rel.split('/');
  for (let i = 1; i < segments.length; i++) {
    await mkdir(join(dir, ...encryptPath(NAME_KEY, segments.slice(0, i).join('/')).split('/')), { recursive: true });
  }
  const path = join(dir, ...encryptPath(NAME_KEY, rel).split('/'));
  await writeFile(path, data);
  return path;
}

test('a target is read with its Dockerfile', async () => {
  const dir = await clone();
  await writeFile(ymlPath(dir), sealed(targetYml('services/api')));
  await put(dir, 'services/api/build.Dockerfile', sealed(DOCKERFILE, { relPath: 'services/api/build.Dockerfile', key: KEY_V1, version: 1 }));
  const keyFor = keys({ 1: KEY_V1, 2: KEY_V2 });
  const r = await read(dir, keyFor);
  expect(r.kind).toBe('ok');
  if (r.kind !== 'ok') return;
  expect(r.config.dev?.target).toBe('api');
  expect(r.target?.kind).toBe('ok');
  if (r.target?.kind !== 'ok') return;
  expect(r.target.dockerfile).toBe(DOCKERFILE);
  expect(r.target.target.name).toBe('api');
  expect(r.target.target.dir).toBe('services/api');
  // The Dockerfile's own key version is asked for.
  expect(keyFor.mock.calls).toEqual([[2], [1]]);
});

test('the Dockerfile path follows dir', async () => {
  const dir = await clone();
  await writeFile(ymlPath(dir), sealed(targetYml('')));
  await put(dir, 'build.Dockerfile', sealed(DOCKERFILE, { relPath: 'build.Dockerfile' }));
  const r = await read(dir);
  expect(r.kind === 'ok' && r.target?.kind === 'ok' && r.target.dockerfile).toBe(DOCKERFILE);
});

test('a bad target is configInvalid', async () => {
  const dir = await clone();
  const cases = [
    // A key error in the chosen target.
    targetYml('services/api').replace('      artifacts: [bin]\n', '      artifacts: [bin]\n      network: maybe\n'),
    // The chosen target is not there.
    targetYml('services/api').replace('  target: api', '  target: web'),
    // No targets at all.
    'devImage: go\ndev:\n  target: api\n',
  ];
  for (const yml of cases) {
    await writeFile(ymlPath(dir), sealed(yml));
    const r = await read(dir);
    expect(r.kind === 'ok' && r.target, yml).toEqual({ kind: 'configInvalid' });
  }
});

test('a missing or broken Dockerfile is dockerfileUnreadable', async () => {
  const dir = await clone();
  await writeFile(ymlPath(dir), sealed(targetYml('services/api')));
  const target = async () => {
    const r = await read(dir);
    return r.kind === 'ok' ? r.target : r;
  };
  expect(await target()).toEqual({ kind: 'dockerfileUnreadable' });

  const rel = 'services/api/build.Dockerfile';
  const path = await put(dir, rel, sealed(DOCKERFILE, { relPath: rel, projectId: OTHER }));
  expect(await target()).toEqual({ kind: 'dockerfileUnreadable' });

  const tampered = sealed(DOCKERFILE, { relPath: rel });
  tampered[tampered.length - 1]! ^= 1;
  await writeFile(path, tampered);
  expect(await target()).toEqual({ kind: 'dockerfileUnreadable' });

  // Sealed for another path: the path is in the authenticated data.
  await writeFile(path, sealed(DOCKERFILE, { relPath: 'services/api/run.Dockerfile' }));
  expect(await target()).toEqual({ kind: 'dockerfileUnreadable' });

  await writeFile(path, sealed(`# ${'x'.repeat(MAX_TARGET_DOCKERFILE_BYTES)}\n`, { relPath: rel }));
  expect(await target()).toEqual({ kind: 'dockerfileUnreadable' });

  await writeFile(path, sealed('x'.repeat(MAX_TARGET_DOCKERFILE_BYTES), { relPath: rel }));
  const full = await target();
  expect(full?.kind === 'ok' && full.dockerfile.length).toBe(MAX_TARGET_DOCKERFILE_BYTES);

  // A file where a folder of the path should be.
  const services = join(dir, encryptPath(NAME_KEY, 'services'));
  await rm(services, { recursive: true });
  await writeFile(services, 'x');
  expect(await target()).toEqual({ kind: 'dockerfileUnreadable' });
});

test.skipIf(process.platform === 'win32')('a Dockerfile behind a link is dockerfileUnreadable', async () => {
  const dir = await clone();
  await writeFile(ymlPath(dir), sealed(targetYml('services/api')));
  const rel = 'services/api/build.Dockerfile';
  const path = await put(dir, rel, sealed(DOCKERFILE, { relPath: rel }));
  const real = join(dir, 'real');
  await writeFile(real, sealed(DOCKERFILE, { relPath: rel }));
  await rm(path);
  await symlink(real, path);
  const r = await read(dir);
  expect(r.kind === 'ok' && r.target).toEqual({ kind: 'dockerfileUnreadable' });
});

test.skipIf(process.platform === 'win32')('a Dockerfile under a linked folder is dockerfileUnreadable', async () => {
  // The link's target holds a Dockerfile that would decrypt: only the folder check refuses it.
  const outside = await clone();
  const rel = 'services/api/build.Dockerfile';
  await put(outside, rel, sealed(DOCKERFILE, { relPath: rel }));
  const dir = await clone();
  await writeFile(ymlPath(dir), sealed(targetYml('services/api')));
  await symlink(join(outside, encryptPath(NAME_KEY, 'services')), join(dir, encryptPath(NAME_KEY, 'services')));
  const r = await read(dir);
  expect(r.kind === 'ok' && r.target).toEqual({ kind: 'dockerfileUnreadable' });
  // The same layout as real folders is read.
  const real = await clone();
  await writeFile(ymlPath(real), sealed(targetYml('services/api')));
  await put(real, rel, sealed(DOCKERFILE, { relPath: rel }));
  const ok = await read(real);
  expect(ok.kind === 'ok' && ok.target?.kind).toBe('ok');
});

test('withTarget false reads no Dockerfile', async () => {
  const dir = await clone();
  await writeFile(ymlPath(dir), sealed(targetYml('services/api')));
  await put(dir, 'services/api/build.Dockerfile', sealed(DOCKERFILE, { relPath: 'services/api/build.Dockerfile' }));
  const openSpy = vi.fn(open);
  const r = await read(dir, keys({ 2: KEY_V2 }), { lstat, open: openSpy }, false);
  expect(r.kind).toBe('ok');
  expect(r.kind === 'ok' && 'target' in r).toBe(false);
  expect(openSpy).toHaveBeenCalledTimes(1);
});

test('invalid carries the declaration', async () => {
  const dir = await clone();
  await writeFile(ymlPath(dir), sealed('devImage: Bad Ref\ndev:\n  target: api\n'));
  expect(await read(dir)).toEqual({ kind: 'invalid', field: 'devImage', devTargetDeclared: true });
  await writeFile(ymlPath(dir), sealed('dev:\n  target: api\na: [\n'));
  expect(await read(dir)).toEqual({ kind: 'invalid', field: 'yaml', devTargetDeclared: false });
});

test('no dev.target, no target read', async () => {
  const dir = await clone();
  await writeFile(ymlPath(dir), sealed(targetYml('services/api').replace('dev:\n  target: api\n', '')));
  const openSpy = vi.fn(open);
  const r = await read(dir, keys({ 2: KEY_V2 }), { lstat, open: openSpy });
  expect(r.kind).toBe('ok');
  expect(r.kind === 'ok' && 'target' in r).toBe(false);
  expect(openSpy).toHaveBeenCalledTimes(1);
  // An invalid dev.target is a dev error: no target is read either.
  await writeFile(ymlPath(dir), sealed('devImage: go\ndev:\n  target: API\n'));
  const bad = await read(dir);
  expect(bad.kind === 'ok' && bad.config.devError).toBe('dev.target');
  expect(bad.kind === 'ok' && 'target' in bad).toBe(false);
});
