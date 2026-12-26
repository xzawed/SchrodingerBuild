import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { pinnedFile } from '../src/pinned-download.js';

// Another window keeps its checked download right after this one looked at the wrong file (Bugbot, Grok). The real
// module, with something done between two of its steps.
const after = vi.hoisted(() => ({ stat: undefined as (() => void) | undefined }));
vi.mock('node:fs/promises', async (original) => {
  const real = await original<typeof import('node:fs/promises')>();
  return {
    ...real,
    stat: async (path: string) => {
      const s = await real.stat(path);
      after.stat?.();
      after.stat = undefined;
      return s;
    },
  };
});

const BYTES = Buffer.from('the pinned file');
const dir = mkdtempSync(join(tmpdir(), 'sbuild-pinned-race-'));
afterEach(() => rmSync(dir, { recursive: true, force: true }));

it('uses and keeps the file another window put in place of a wrong one', async () => {
  const kept = join(dir, '1-a.vsix');
  writeFileSync(kept, 'wrong');
  after.stat = () => {
    writeFileSync(join(dir, 'other'), BYTES);
    renameSync(join(dir, 'other'), kept);
  };
  const r = await pinnedFile({
    name: 'a.vsix',
    pin: { version: '1', size: BYTES.length, sha256: createHash('sha256').update(BYTES).digest('hex'), url: 'https://example.invalid/' },
    dir,
    signal: new AbortController().signal,
    fetch: () => Promise.reject(new Error('no network')),
    onDownload: () => {},
  });
  expect(r.ok && [r.from, r.bytes.equals(BYTES)]).toEqual(['cache', true]);
  expect(readdirSync(dir)).toEqual(['1-a.vsix']);
  expect(readFileSync(kept).equals(BYTES)).toBe(true);
});
