import { randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { BundleOpener, encryptFile, encryptPath } from '@sbuild/crypto';
import { afterEach, vi } from 'vitest';
import type { RunManifest } from '../src/helper/frame.js';
import { PayloadReader, type Manifest, type PayloadEvent } from '../src/helper/payload.js';

export const PROJECT = '0f6a1c2e-1111-4222-8333-444455556666';
export const OTHER_PROJECT = '7a6b5c4d-2222-4333-8444-555566667777';
export const IMAGE_ID = `sha256:${'ab'.repeat(32)}`;
export const OUTPUT_NAME = '20261128T120000Z-0123abcd.sbx';
export const win32 = process.platform === 'win32';

export const RUN: RunManifest = {
  dockerfile: 'FROM alpine:3.20\n',
  command: ['./out/app', '--port', '8080'],
  ports: [8080],
  env: { RUST_LOG: 'info' },
  writable: ['/data'],
};

const made: string[] = [];

/**
 * vi.waitFor with room for a command's real git calls (findClone, cloneHead), which take about 0.7 s together on
 * Windows; vi.waitFor's default of 1 s made the command tests flaky there. A hang still fails well inside the test
 * timeout (vitest.config.ts). Waits that measure a window keep their own timeout.
 */
export const until = <T>(assertion: () => T | Promise<T>): Promise<T> => vi.waitFor(assertion, { timeout: 10_000 });

/** A temporary folder that goes after the test if the file calls `useTempDirs`. */
export async function makeTempDir(prefix = 'sbuild-helper-'): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  made.push(dir);
  return dir;
}

/** Temporary folders removed after each test of the file that calls this at module level. */
export function useTempDirs(): () => Promise<string> {
  afterEach(async () => {
    await Promise.all(made.splice(0).map((d) => rm(d, { recursive: true, force: true, maxRetries: 3 })));
  });
  return () => makeTempDir();
}

export interface Keys {
  nameKey: Buffer;
  deks: Map<number, Buffer>;
}

export function newKeys(versions: number[] = [1]): Keys {
  return { nameKey: randomBytes(32), deks: new Map(versions.map((v) => [v, randomBytes(32)])) };
}

export function keyLookup(keys: Keys, projectId = PROJECT) {
  return (p: string, v: number) => (p === projectId ? keys.deks.get(v) : undefined);
}

/** Writes plaintext files to `root` the way the repository stores them: encrypted names and contents. */
export async function writeCipherTree(
  root: string,
  keys: Keys,
  files: Record<string, string | Buffer>,
  opts: { version?: number; projectId?: string } = {},
): Promise<void> {
  const version = opts.version ?? [...keys.deks.keys()][0]!;
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(root, ...encryptPath(keys.nameKey, rel).split('/'));
    await mkdir(dirname(abs), { recursive: true });
    await writeFile(
      abs,
      encryptFile({
        key: keys.deks.get(version)!,
        projectId: opts.projectId ?? PROJECT,
        dekVersion: version,
        relPath: rel,
        plaintext: Buffer.from(content),
      }),
    );
  }
}

/** The encrypted form of a plaintext path, as an absolute path under `root`. */
export function cipherPath(root: string, keys: Keys, rel: string): string {
  return join(root, ...encryptPath(keys.nameKey, rel).split('/'));
}

/** Every file under `root`, as sorted '/'-joined relative paths. */
export async function listFiles(root: string): Promise<string[]> {
  const out: string[] = [];
  const walk = async (dir: string, rel: string): Promise<void> => {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const childRel = rel === '' ? entry.name : `${rel}/${entry.name}`;
      if (entry.isDirectory()) await walk(join(dir, entry.name), childRel);
      else out.push(childRel);
    }
  };
  await walk(root, '');
  return out.sort();
}

/** Each folder once and 50 files at a time: one after another, a thousand files take seconds on Windows. */
export async function writeFiles(root: string, files: Record<string, string | Buffer>): Promise<void> {
  const all = Object.entries(files).map(([rel, content]) => ({ abs: join(root, ...rel.split('/')), content }));
  for (const dir of new Set(all.map((f) => dirname(f.abs)))) await mkdir(dir, { recursive: true });
  for (let i = 0; i < all.length; i += 50) {
    await Promise.all(all.slice(i, i + 50).map((f) => writeFile(f.abs, f.content)));
  }
}

/** Opens a bundle file with the artifact key and returns its manifest and each file's bytes. */
export async function openBundle(path: string, artifactKey: Buffer): Promise<{ manifest: Manifest; files: Buffer[] }> {
  const opener = new BundleOpener({ getArtifactKey: () => artifactKey });
  const reader = new PayloadReader();
  const events: PayloadEvent[] = [];
  for (const chunk of [...opener.push(await readFile(path)), ...opener.end()]) events.push(...reader.push(chunk));
  reader.end();
  const first = events[0]!;
  if (first.kind !== 'manifest') throw new Error('no manifest');
  const files = first.manifest.files.map(() => [] as Buffer[]);
  for (const e of events) if (e.kind === 'data') files[e.index]!.push(Buffer.from(e.bytes));
  return { manifest: first.manifest, files: files.map((p) => Buffer.concat(p)) };
}
