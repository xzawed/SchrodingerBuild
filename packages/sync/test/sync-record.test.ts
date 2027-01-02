import { appendFileSync, writeFileSync } from 'node:fs';
import * as fsp from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { decryptPath, encryptPath } from '@sbuild/crypto';
import type { SyncEngine, SyncEngineOptions } from '../src/engine.js';
import type { KeyRing } from '../src/keyring.js';
import { type RepoWrite, type RepoWriteResult, type RepoWriter, directRepoWriter } from '../src/repo-writer.js';
import { nodeFs, sha256hex } from '../src/fs-util.js';
import { type SyncedFile, SyncRecord } from '../src/sync-record.js';
import { DEFAULT_VAULT_EXCLUDES, vaultFileName } from '../src/vault.js';
import {
  OTHER_PROJECT_ID,
  PROJECT_ID,
  type Pair,
  ScriptedWriter,
  cleanupAll,
  decryptAt,
  faultyFs,
  hookedFs,
  listTree,
  makeKeys,
  putCipher,
  putPlain,
  readText,
  startEngine,
  tmpPair,
  tmpTriple,
} from './helpers.js';

// The record's writes, so that a test can make one fail.
vi.mock('node:fs', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:fs')>();
  return { ...real, appendFileSync: vi.fn(real.appendFileSync), writeFileSync: vi.fn(real.writeFileSync) };
});

afterEach(cleanupAll);

const now = () => new Date(Date.UTC(2026, 10, 3, 1, 2, 3));
const STAMP = '20261103T010203Z';
/** The record is written only when the engine is disposed: an engine that is just left has "crashed" before that. */
const NEVER = 3_600_000;

interface Box extends Pair {
  keys: KeyRing;
  /** The container's folder for the record. */
  record: string;
}

async function box(files: Record<string, string> = {}): Promise<Box> {
  const pair = await tmpPair();
  const keys = makeKeys();
  for (const [rel, text] of Object.entries(files)) await putCipher(pair.repo, keys, rel, text);
  return { ...pair, keys, record: join(dirname(pair.repo), 'record') };
}

/** An engine as the workspace extension starts it. */
async function run(b: Box, opts: Partial<SyncEngineOptions> = {}) {
  const started = startEngine(b, b.keys, { recordDir: b.record, recordQuietMs: NEVER, now, retryDelaysMs: [], ...opts });
  await started.engine.initialLoad();
  await started.engine.fullRescan();
  return started;
}

/** Runs the engine once and stops it, as a window reload does. */
async function synced(files: Record<string, string>): Promise<Box> {
  const b = await box(files);
  await (await run(b)).engine.dispose();
  return b;
}

const hostRemoves = (b: Box, rel: string) => fsp.rm(join(b.repo, encryptPath(b.keys.nameKey, rel)), { recursive: true });
const hostFile = (b: Box, rel: string) => join(b.repo, encryptPath(b.keys.nameKey, rel));

/** Every file of both sides with its text. */
async function sides(b: Box): Promise<{ ws: Record<string, string>; repo: Record<string, string> }> {
  const ws: Record<string, string> = {};
  for (const rel of await listTree(b.ws)) ws[rel] = await readText(join(b.ws, rel));
  const repo: Record<string, string> = {};
  for (const rel of await listTree(b.repo)) {
    const plainRel = decryptPath(b.keys.nameKey, rel);
    repo[plainRel] = (await decryptAt(b.repo, b.keys, plainRel)).text;
  }
  return { ws, repo };
}

async function recordFiles(b: Box): Promise<string[]> {
  return (await fsp.readdir(b.record).catch(() => [])).sort();
}

async function recordPath(b: Box): Promise<string> {
  const names = await recordFiles(b);
  expect(names).toHaveLength(1);
  return join(b.record, names[0]);
}

describe('the next engine of the same workspace', () => {
  test('a saved file follows the text its draft names and the clone has, not the recorded one', async () => {
    const b = await synced({ 'x.txt': 'v0\n', 'same.txt': 's\n' });
    // The last engine had sent v1 and was gone before the answer. The file was saved once more.
    await putCipher(b.repo, b.keys, 'x.txt', 'v1\n');
    await putPlain(b.ws, 'x.txt', 'mine\n');

    const { engine, issues } = startEngine(b, b.keys, { recordDir: b.record, recordQuietMs: NEVER, now, retryDelaysMs: [] });
    await engine.adoptBases([{ plainRel: 'x.txt', bases: ['v0\n', 'v1\n'].map((text) => sha256hex(Buffer.from(text))) }]);
    await engine.initialLoad();
    await engine.fullRescan();

    const expected = { 'same.txt': 's\n', 'x.txt': 'mine\n' };
    expect(await sides(b)).toEqual({ ws: expected, repo: expected });
    expect(issues).toEqual([]);
  });

  test('files nobody edited follow what the repo changed, deleted and renamed meanwhile', async () => {
    const b = await synced({ 'a.txt': 'old a\n', 'b.txt': 'b\n', 'dir/c.txt': 'c\n', 'dir/sub/d.txt': 'd\n', 'same.txt': 's\n' });
    await putCipher(b.repo, b.keys, 'a.txt', 'new a\n');
    await hostRemoves(b, 'b.txt');
    await hostRemoves(b, 'dir');
    await putCipher(b.repo, b.keys, 'moved/c.txt', 'c\n');

    const { issues } = await run(b);
    const expected = { 'a.txt': 'new a\n', 'moved/c.txt': 'c\n', 'same.txt': 's\n' };
    expect(await sides(b)).toEqual({ ws: expected, repo: expected });
    expect(await fsp.readdir(b.ws)).toEqual(['a.txt', 'moved', 'same.txt']);
    expect(issues).toEqual([]);
  });

  test('a folder nobody edited follows the repo that made a file of it meanwhile, and one with an edit is kept beside it', async () => {
    const b = await synced({ 'mod/a.ts': 'a\n', 'mod/sub/b.ts': 'b\n', 'mine/a.ts': 'a\n', 'mine/b.ts': 'b\n' });
    await putPlain(b.ws, 'mine/a.ts', 'edited\n');
    for (const rel of ['mod', 'mine']) {
      await hostRemoves(b, rel);
      await putCipher(b.repo, b.keys, rel, 'one file\n');
    }
    const { issues } = await run(b);
    const copy = `mine.sbuild-conflict-${STAMP}`;
    const expected = { mod: 'one file\n', mine: 'one file\n', [`${copy}/a.ts`]: 'edited\n', [`${copy}/b.ts`]: 'b\n' };
    expect(await sides(b)).toEqual({ ws: expected, repo: expected });
    expect(issues).toEqual([{ code: 'CONFLICT', plainRel: 'mine' }]);
  });

  test.each([
    ['an edit', 'mod/b.ts', 'edited\n'],
    ['a new file', 'mod/new.ts', 'new\n'],
  ])('%s saved while such a folder is being removed is kept beside the file', async (_, rel, text) => {
    const b = await synced({ 'mod/a.ts': 'a\n', 'mod/b.ts': 'b\n' });
    await hostRemoves(b, 'mod');
    await putCipher(b.repo, b.keys, 'mod', 'one file\n');
    let saved = false;
    const unlink: typeof nodeFs.unlink = async (path) => {
      await nodeFs.unlink(path);
      if (saved || String(path) !== join(b.ws, 'mod', 'a.ts')) return;
      saved = true;
      await putPlain(b.ws, rel, text);
    };
    const { issues } = await run(b, { fs: { ...nodeFs, unlink } });
    expect(saved).toBe(true);
    // What was removed before was as last synced, and the repo has deleted it: gone, as any such file.
    const expected = { mod: 'one file\n', [`mod.sbuild-conflict-${STAMP}/${rel.slice('mod/'.length)}`]: text };
    expect(await sides(b)).toEqual({ ws: expected, repo: expected });
    expect(issues).toEqual([{ code: 'CONFLICT', plainRel: 'mod' }]);
  });

  test('an edit made while no engine ran goes to the repo', async () => {
    const b = await synced({ 'a.txt': 'old\n' });
    await putPlain(b.ws, 'a.txt', 'edited\n');
    await putPlain(b.ws, 'new.txt', 'new\n');
    const { issues } = await run(b);
    const expected = { 'a.txt': 'edited\n', 'new.txt': 'new\n' };
    expect(await sides(b)).toEqual({ ws: expected, repo: expected });
    expect(issues).toEqual([]);
  });

  test('a file and a folder deleted while no engine ran are deleted in the repo too', async () => {
    const b = await synced({ 'a.txt': 'a\n', 'dir/b.txt': 'b\n', 'dir/sub/c.txt': 'c\n', 'rest.txt': 'r\n' });
    await fsp.rm(join(b.ws, 'a.txt'));
    await fsp.rm(join(b.ws, 'dir'), { recursive: true });
    const { issues } = await run(b);
    expect(await sides(b)).toEqual({ ws: { 'rest.txt': 'r\n' }, repo: { 'rest.txt': 'r\n' } });
    expect(await fsp.readdir(b.ws)).toEqual(['rest.txt']);
    expect(issues).toEqual([]);
  });

  test('a file changed on both sides stays a conflict with a copy', async () => {
    const b = await synced({ 'a.txt': 'old\n' });
    await putPlain(b.ws, 'a.txt', 'mine\n');
    await putCipher(b.repo, b.keys, 'a.txt', 'theirs\n');
    const { issues } = await run(b);
    const expected = { 'a.txt': 'theirs\n', [`a.txt.sbuild-conflict-${STAMP}`]: 'mine\n' };
    expect(await sides(b)).toEqual({ ws: expected, repo: expected });
    expect(issues).toEqual([{ code: 'CONFLICT', plainRel: 'a.txt' }]);
  });

  test('a file edited here and deleted there, and the other way round, keeps the edit', async () => {
    const b = await synced({ 'mine.txt': 'old\n', 'theirs.txt': 'old\n', 'rest.txt': 'r\n' });
    await putPlain(b.ws, 'mine.txt', 'mine\n');
    await hostRemoves(b, 'mine.txt');
    await fsp.rm(join(b.ws, 'theirs.txt'));
    await putCipher(b.repo, b.keys, 'theirs.txt', 'theirs\n');
    const { issues } = await run(b);
    const expected = { 'mine.txt': 'mine\n', 'rest.txt': 'r\n', 'theirs.txt': 'theirs\n' };
    expect(await sides(b)).toEqual({ ws: expected, repo: expected });
    expect(issues).toEqual([]);
  });

  test('a record written while the engine was idle is enough: the engine that crashed never stopped', async () => {
    const b = await box({ 'a.txt': 'old\n', 'b.txt': 'b\n' });
    await run(b, { recordQuietMs: 0 });
    await vi.waitFor(async () => expect((await readText(await recordPath(b))).trimEnd().split('\n')).toHaveLength(3));
    await putCipher(b.repo, b.keys, 'a.txt', 'new\n');
    await hostRemoves(b, 'b.txt');
    await run(b);
    expect(await sides(b)).toEqual({ ws: { 'a.txt': 'new\n' }, repo: { 'a.txt': 'new\n' } });
  });

  test('what is synced by a second engine reaches the third', async () => {
    const b = await synced({ 'a.txt': 'one\n', 'b.txt': 'b\n' });
    await putCipher(b.repo, b.keys, 'a.txt', 'two\n');
    await (await run(b)).engine.dispose();
    await putCipher(b.repo, b.keys, 'a.txt', 'three\n');
    const { issues } = await run(b);
    expect((await sides(b)).ws).toEqual({ 'a.txt': 'three\n', 'b.txt': 'b\n' });
    expect(issues).toEqual([]);
    expect(await recordFiles(b)).toHaveLength(1);
  });
});

/** Applies every write and answers `answer` for it: the engine does not learn that it landed. */
function lyingWriter(repo: string, answer: RepoWriteResult): RepoWriter {
  const direct = directRepoWriter(nodeFs, repo);
  return {
    apply: async (writes: readonly RepoWrite[]) => {
      await direct.apply(writes);
      return writes.map(() => answer);
    },
    removeTemps: () => direct.removeTemps(),
  };
}

describe('a record that lags behind the last syncs is never worse than none', () => {
  /** What a crashed engine had synced, and what changed on each side before the next one started. */
  type Case = [string, (b: Box, engine: { enqueueWorkspace(rel: string): void; enqueueRepo(rel: string): void; idle(): Promise<void> }) => Promise<void>];
  const cases: Case[] = [
    ['an edit went out, then the old text was put back in the workspace', async (b, engine) => {
      await putPlain(b.ws, 'a.txt', 'edited\n');
      engine.enqueueWorkspace('a.txt');
      await engine.idle();
      await putPlain(b.ws, 'a.txt', 'old\n');
    }],
    ['an edit went out, then the old file was put back in the repo', async (b, engine) => {
      const before = await fsp.readFile(hostFile(b, 'a.txt'));
      await putPlain(b.ws, 'a.txt', 'edited\n');
      engine.enqueueWorkspace('a.txt');
      await engine.idle();
      await fsp.writeFile(hostFile(b, 'a.txt'), before);
    }],
    ['a repo change came in, then the old text was put back in the workspace', async (b, engine) => {
      engine.enqueueRepo(await putCipher(b.repo, b.keys, 'a.txt', 'pulled\n'));
      await engine.idle();
      await putPlain(b.ws, 'a.txt', 'old\n');
    }],
    ['a repo change came in, then the old file was put back in the repo', async (b, engine) => {
      const before = await fsp.readFile(hostFile(b, 'a.txt'));
      engine.enqueueRepo(await putCipher(b.repo, b.keys, 'a.txt', 'pulled\n'));
      await engine.idle();
      await fsp.writeFile(hostFile(b, 'a.txt'), before);
    }],
    ['a repo deletion came in, then the file was put back in the repo', async (b, engine) => {
      const before = await fsp.readFile(hostFile(b, 'a.txt'));
      await hostRemoves(b, 'a.txt');
      engine.enqueueRepo(encryptPath(b.keys.nameKey, 'a.txt'));
      await engine.idle();
      await fsp.writeFile(hostFile(b, 'a.txt'), before);
    }],
    ['a deletion went out, then the file was put back in the repo', async (b, engine) => {
      const before = await fsp.readFile(hostFile(b, 'a.txt'));
      await fsp.rm(join(b.ws, 'a.txt'));
      engine.enqueueWorkspace('a.txt');
      await engine.idle();
      await fsp.writeFile(hostFile(b, 'a.txt'), before);
    }],
    ['a deletion went out, then the file was put back in the workspace', async (b, engine) => {
      await fsp.rm(join(b.ws, 'a.txt'));
      engine.enqueueWorkspace('a.txt');
      await engine.idle();
      await putPlain(b.ws, 'a.txt', 'old\n');
    }],
    ['both sides came to the same text, then the old text was put back in the workspace', async (b, engine) => {
      await putPlain(b.ws, 'a.txt', 'same\n');
      engine.enqueueRepo(await putCipher(b.repo, b.keys, 'a.txt', 'same\n'));
      await engine.idle();
      await putPlain(b.ws, 'a.txt', 'old\n');
    }],
    ['a new file came in and was deleted in the workspace', async (b, engine) => {
      engine.enqueueRepo(await putCipher(b.repo, b.keys, 'new.txt', 'new\n'));
      await engine.idle();
      await fsp.rm(join(b.ws, 'new.txt'));
    }],
    ['a folder became a file in the repo, then the folder was put back there', async (b, engine) => {
      const before = await fsp.readFile(hostFile(b, 'dir/b.txt'));
      await hostRemoves(b, 'dir');
      await putCipher(b.repo, b.keys, 'dir', 'now a file\n');
      engine.enqueueRepo(encryptPath(b.keys.nameKey, 'dir'));
      await engine.idle();
      await hostRemoves(b, 'dir');
      await fsp.mkdir(hostFile(b, 'dir'));
      await fsp.writeFile(hostFile(b, 'dir/b.txt'), before);
    }],
  ];

  for (const [what, scenario] of cases) {
    test(`crash between a sync and the write of the record: ${what}`, async () => {
      const outcomes = [];
      for (const recordDir of [true, false]) {
        // The record of the earlier engine is there: it tells of the state before the crashed engine's syncs.
        const b = await synced({ 'a.txt': 'old\n', 'dir/b.txt': 'b\n', 'rest.txt': 'r\n' });
        const extra = recordDir ? {} : { recordDir: undefined };
        const crashed = await run(b, extra);
        await scenario(b, crashed.engine);
        const { issues } = await run(b, extra);
        outcomes.push({ ...(await sides(b)), issues: issues.map((i) => [i.code, i.plainRel]) });
      }
      const [withRecord, without] = outcomes;
      expect(withRecord).toEqual(without);
    });
  }

  /** The process dies right after `method` changed the workspace; then the repo gets back what it had before. */
  const deaths: Array<[string, 'unlink' | 'rename', string, (b: Box) => Promise<string>]> = [
    ['a file was deleted here as in the repo', 'unlink', 'a.txt', async (b) => {
      await hostRemoves(b, 'a.txt');
      return 'a.txt';
    }],
    ['a file made room for a folder of the repo', 'unlink', 'a.txt', async (b) => {
      await hostRemoves(b, 'a.txt');
      await putCipher(b.repo, b.keys, 'a.txt/inner.txt', 'inner\n');
      return 'a.txt';
    }],
    ['a file was replaced by the one of the repo', 'rename', 'a.txt', async (b) => {
      await putCipher(b.repo, b.keys, 'a.txt', 'pulled\n');
      return 'a.txt';
    }],
    ['a folder was moved aside for a file of the repo', 'rename', 'dir', async (b) => {
      await putPlain(b.ws, 'dir/mine.txt', 'mine\n');
      await hostRemoves(b, 'dir');
      await putCipher(b.repo, b.keys, 'dir', 'now a file\n');
      return 'dir/b.txt';
    }],
    ['a file of a folder made room for a file of the repo', 'unlink', 'dir', async (b) => {
      await hostRemoves(b, 'dir');
      await putCipher(b.repo, b.keys, 'dir', 'now a file\n');
      return 'dir/b.txt';
    }],
  ];
  for (const [what, method, changed, change] of deaths) {
    test(`the process dies right after ${what}`, async () => {
      const outcomes = [];
      for (const recordDir of [true, false]) {
        const b = await synced({ 'a.txt': 'old\n', 'dir/b.txt': 'b\n', 'rest.txt': 'r\n' });
        const extra = recordDir ? {} : { recordDir: undefined };
        const hooked = hookedFs();
        const { engine } = await run(b, { ...extra, fs: hooked.fs });
        const kept = { 'a.txt': await fsp.readFile(hostFile(b, 'a.txt')), 'dir/b.txt': await fsp.readFile(hostFile(b, 'dir/b.txt')) };
        let wake!: () => void;
        const dead = new Promise<void>((died) =>
          hooked.after(method, (path) => path === join(b.ws, changed) || dirname(path) === join(b.ws, changed), () => {
            died();
            return new Promise((resolve) => (wake = resolve));
          }),
        );
        const back = (await change(b)) as keyof typeof kept;
        engine.enqueueRepo(encryptPath(b.keys.nameKey, changed));
        await dead;
        await fsp.rm(hostFile(b, changed), { recursive: true, force: true });
        await fsp.mkdir(dirname(hostFile(b, back)), { recursive: true });
        await fsp.writeFile(hostFile(b, back), kept[back]);

        const { issues } = await run(b, extra);
        const after = await sides(b);
        wake();
        // What the repo got back stays there.
        expect(after.repo).toMatchObject({ 'a.txt': 'old\n', 'dir/b.txt': 'b\n', 'rest.txt': 'r\n' });
        outcomes.push({ ...after, issues: issues.map((i) => [i.code, i.plainRel]) });
      }
      expect(outcomes[0]).toEqual(outcomes[1]);
    });
  }

  /** What the engine changes in the workspace for the user keeps its line: the next engine sends it as the user's own. */
  const forUser: Array<[string, 'unlink' | 'rename', (b: Box, engine: SyncEngine) => Promise<unknown>, Record<string, string>]> = [
    ['a merge result was written to the workspace', 'rename', async (b, engine) => {
      const baseCipher = await fsp.readFile(hostFile(b, 'a.txt'));
      const repoRel = encryptPath(b.keys.nameKey, 'a.txt');
      return engine.writeMergeResult({ plainRel: 'a.txt', repoRel, baseCipher, text: Buffer.from('merged\n') });
    }, { 'a.txt': 'merged\n', 'rest.txt': 'r\n' }],
    ['the user had a file deleted', 'unlink', (b, engine) =>
      engine.settlePath({ plainRel: 'a.txt', repoRel: encryptPath(b.keys.nameKey, 'a.txt'), deleteWorkspace: true }), { 'rest.txt': 'r\n' }],
  ];
  for (const [what, method, act, expected] of forUser) {
    test(`the process dies right after ${what}: the next engine brings it to the repo`, async () => {
      const b = await synced({ 'a.txt': 'old\n', 'rest.txt': 'r\n' });
      const hooked = hookedFs();
      const { engine } = await run(b, { fs: hooked.fs });
      let wake!: () => void;
      const dead = new Promise<void>((died) =>
        hooked.after(method, (path) => path === join(b.ws, 'a.txt'), () => {
          died();
          return new Promise((resolve) => (wake = resolve));
        }),
      );
      const acting = act(b, engine).catch(() => undefined);
      await dead;

      const { issues } = await run(b);
      const after = await sides(b);
      wake();
      await acting;
      expect(after).toEqual({ ws: expected, repo: expected });
      expect(issues).toEqual([]);
    });
  }

  const answers = (['unanswered', 'failed', 'no-session', 'unconfirmed'] as const).flatMap((kind) => [[kind, false] as const, [kind, true] as const]);
  for (const [kind, batched] of answers) {
    test(`a ${batched ? 'batched ' : ''}write that landed but was answered ${kind} before the engine stopped, then the old text again`, async () => {
      const b = await synced({ 'a.txt': 'old\n', 'rest.txt': 'r\n' });
      const second = startEngine(b, b.keys, {
        recordDir: b.record,
        recordQuietMs: NEVER,
        now,
        retryDelaysMs: [],
        repoWriter: lyingWriter(b.repo, { kind }),
        ...(batched ? { batch: { maxOps: 100, maxBytes: 1_000_000 } } : {}),
      });
      await second.engine.initialLoad();
      await putPlain(b.ws, 'a.txt', 'edited\n');
      if (batched) await second.engine.fullRescan();
      else second.engine.enqueueWorkspace('a.txt');
      await second.engine.idle();
      await second.engine.dispose();
      expect((await sides(b)).repo['a.txt']).toBe('edited\n');

      await putPlain(b.ws, 'a.txt', 'old\n');
      await run(b);
      // The text that was put back is not taken for the one that was synced last, and so not replaced.
      const { ws, repo } = await sides(b);
      expect(Object.values(ws)).toContain('old\n');
      expect(repo).toEqual(ws);
      // A failed batched write had its path looked at again: that engine knew by the end that it had landed.
      const known = batched && (kind === 'failed' || kind === 'unanswered');
      expect(Object.values(ws).includes('edited\n')).toBe(!known);
    });
  }

  test('the engine is stopped while a write is on its way: that file is judged by its content', async () => {
    const b = await synced({ 'a.txt': 'old\n', 'rest.txt': 'r\n' });
    const writer = new ScriptedWriter(b.repo);
    const second = await run(b, { repoWriter: writer });
    writer.hold();
    await putPlain(b.ws, 'a.txt', 'edited\n');
    second.engine.enqueueWorkspace('a.txt');
    await writer.held;
    await second.engine.dispose();
    const lines = (await readText(await recordPath(b))).trimEnd().split('\n');
    expect(JSON.parse(lines.at(-1)!)).toEqual([encryptPath(b.keys.nameKey, 'a.txt')]);

    await putCipher(b.repo, b.keys, 'rest.txt', 'pulled\n');
    const { issues } = await run(b);
    // Kept apart, as without a record: the engine does not know which text the write left.
    expect((await sides(b)).ws).toEqual({ 'a.txt': 'old\n', [`a.txt.sbuild-conflict-${STAMP}`]: 'edited\n', 'rest.txt': 'pulled\n' });
    expect(issues).toEqual([{ code: 'CONFLICT', plainRel: 'a.txt' }]);
  });
});

describe('an unusable record is no record', () => {
  /** What an engine without a record does after the repo changed one file and deleted another. */
  const asBefore = async (b: Box) => {
    await putCipher(b.repo, b.keys, 'a.txt', 'new\n');
    await hostRemoves(b, 'b.txt');
    const { issues } = await run(b);
    const expected = { 'a.txt': 'new\n', [`a.txt.sbuild-conflict-${STAMP}`]: 'old\n', 'b.txt': 'b\n', 'c.txt': 'c\n' };
    expect(await sides(b)).toEqual({ ws: expected, repo: expected });
    expect(issues).toEqual([{ code: 'CONFLICT', plainRel: 'a.txt' }]);
  };
  const damaged: Array<[string, (text: string) => string]> = [
    ['empty', () => ''],
    ['cut in the middle of a line', (text) => text.slice(0, -10)],
    ['cut at the end of a line of its first write', (text) => `${text.trimEnd().split('\n').slice(0, -1).join('\n')}\n`],
    ['with a line that is no JSON', (text) => `${text}x\n`],
    ['with a line of another shape', (text) => `${text}["a","b"]\n`],
    ['with a hash that is none', (text) => `${text}["a","b","c"]\n`],
    ['with a path that is no encrypted one', (text) => `${text}["a","${'0'.repeat(64)}","${'0'.repeat(24)}"]\n`],
    ['of another version', (text) => text.replace('"v":1', '"v":2')],
    ['of another project', (text) => text.replace(PROJECT_ID, OTHER_PROJECT_ID)],
    ['of another workspace', (text) => text.replace(/"root":"[^"]*"/, '"root":"1:2"')],
  ];

  for (const [what, damage] of damaged) {
    test(what, async () => {
      const b = await synced({ 'a.txt': 'old\n', 'b.txt': 'b\n', 'c.txt': 'c\n' });
      // The second engine writes the lines it took over in one piece.
      await (await run(b)).engine.dispose();
      const path = await recordPath(b);
      const text = await readText(path);
      const next = damage(text);
      expect(next).not.toBe(text);
      await fsp.writeFile(path, next);
      await asBefore(b);
    });
  }

  test('missing', async () => {
    const b = await synced({ 'a.txt': 'old\n', 'b.txt': 'b\n', 'c.txt': 'c\n' });
    await fsp.rm(b.record, { recursive: true });
    await asBefore(b);
  });

  test('an unusable record is replaced: the engine after that has one', async () => {
    const b = await synced({ 'a.txt': 'old\n', 'b.txt': 'b\n', 'c.txt': 'c\n' });
    await fsp.writeFile(await recordPath(b), '');
    await (await run(b)).engine.dispose();
    await putCipher(b.repo, b.keys, 'a.txt', 'new\n');
    const { issues } = await run(b);
    expect((await sides(b)).ws).toEqual({ 'a.txt': 'new\n', 'b.txt': 'b\n', 'c.txt': 'c\n' });
    expect(issues).toEqual([]);
  });
});

describe('the workspace is not what the record tells of', () => {
  test('an empty workspace is filled again and the repo keeps its files', async () => {
    const b = await synced({ 'a.txt': 'a\n', 'dir/b.txt': 'b\n' });
    for (const name of await fsp.readdir(b.ws)) await fsp.rm(join(b.ws, name), { recursive: true });
    const before = await listTree(b.repo);
    const { issues } = await run(b);
    expect(await sides(b)).toEqual({ ws: { 'a.txt': 'a\n', 'dir/b.txt': 'b\n' }, repo: { 'a.txt': 'a\n', 'dir/b.txt': 'b\n' } });
    expect(await listTree(b.repo)).toEqual(before);
    expect(issues).toEqual([]);
  });

  for (const how of ['stopped', 'crashed'] as const) {
    test(`the first load was ${how} half way: the rest comes in and nothing is deleted in the repo`, async () => {
      const files = Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`dir${i % 3}/f${i}.txt`, `${i}\n`]));
      const b = await box(files);
      let reads = 0;
      const held = faultyFs([{ method: 'readFile', match: (path) => path.startsWith(b.repo) && ++reads === 6, times: 1, hold: true }]);
      const first = startEngine(b, b.keys, { recordDir: b.record, recordQuietMs: 0, fs: held.fs });
      const loading = first.engine.initialLoad();
      await held.held;
      const partly = (await listTree(b.ws)).length;
      expect(partly).toBeGreaterThan(0);
      expect(partly).toBeLessThan(12);
      if (how === 'stopped') {
        const stopping = first.engine.dispose();
        held.release();
        await Promise.all([stopping, loading]);
      }
      const { issues } = await run(b);
      expect(await sides(b)).toEqual({ ws: files, repo: files });
      expect(issues).toEqual([]);
      held.release();
    });
  }
});

test('a folder moved aside before its files were sent is still judged by what was synced in it', async () => {
  const b = await box({ '.gitignore': '*.log\n', 'x/tracked.log': 'log\n', 'x/deep/other.log': 'other\n' });
  const writer = new ScriptedWriter(b.repo);
  const first = await run(b, { repoWriter: writer });
  await putPlain(b.ws, 'x/ignored.log', 'never synced\n');
  await hostRemoves(b, 'x');
  await putCipher(b.repo, b.keys, 'x', 'a file now\n');
  // The session ends before the copy goes out.
  writer.next(...Array.from({ length: 20 }, () => ({ kind: 'no-session' as const })));
  first.engine.enqueueRepo(encryptPath(b.keys.nameKey, 'x'));
  await first.engine.idle();
  await first.engine.dispose();

  const copy = `x.sbuild-conflict-${STAMP}`;
  const { issues } = await run(b);
  expect((await sides(b)).repo).toEqual({
    '.gitignore': '*.log\n',
    x: 'a file now\n',
    [`${copy}/tracked.log`]: 'log\n',
    [`${copy}/deep/other.log`]: 'other\n',
  });
  expect(issues).toEqual([]);
});

test('the record holds no plaintext name, no text and no key', async () => {
  const b = await synced({ 'secret-name.txt': 'secret-text\n', 'secret-dir/inner.txt': 'x\n' });
  await putPlain(b.ws, 'secret-name.txt', 'my-words\n');
  await putCipher(b.repo, b.keys, 'secret-name.txt', 'their-words\n');
  await (await run(b)).engine.dispose();
  const text = await readText(await recordPath(b));
  expect(text.split('\n').length).toBeGreaterThan(4);
  // Each with a character no encrypted name has: a short word alone can turn up in one by chance.
  for (const word of ['secret-', '-dir', 'inner.', 'conflict-', 'my-words', 'their-words']) expect(text).not.toContain(word);
  for (const key of [b.keys.nameKey, b.keys.active.key]) {
    for (const form of ['hex', 'base64', 'base64url'] as const) expect(text).not.toContain(key.toString(form));
  }
});

test('without a record folder nothing is kept', async () => {
  const b = await box({ 'a.txt': 'a\n' });
  await (await run(b, { recordDir: undefined })).engine.dispose();
  expect(await fsp.readdir(dirname(b.repo))).toEqual(['repo', 'ws']);
});

test('the vault keeps its own rules: an ignored file is in the vault and not in the record', async () => {
  const t = await tmpTriple();
  const keys = makeKeys();
  const b: Box = { ...t, keys, record: join(dirname(t.repo), 'record') };
  await putCipher(b.repo, keys, '.gitignore', '.env\n');
  const vaulted = async () => {
    const { engine, issues } = startEngine(b, keys, { recordDir: b.record, recordQuietMs: NEVER });
    await engine.initialLoad();
    engine.enableVault({ root: t.ignored, excludes: DEFAULT_VAULT_EXCLUDES, maxBytes: 1_048_576 });
    const restored = await engine.restoreVault();
    await engine.fullRescan();
    return { engine, issues, restored };
  };
  await putPlain(b.ws, '.env', 'A=1\n');
  await (await vaulted()).engine.dispose();
  expect(await fsp.readdir(t.ignored)).toEqual([vaultFileName(keys.nameKey, '.env')]);
  expect((await readText(await recordPath(b))).trimEnd().split('\n')).toHaveLength(2);

  // Deleted while no engine ran: the vault brings it back, record or not.
  await fsp.rm(join(b.ws, '.env'));
  const again = await vaulted();
  expect(again.restored.restored).toBe(1);
  expect(await readText(join(b.ws, '.env'))).toBe('A=1\n');
  expect(again.issues).toEqual([]);
});

test('a file whose key version was destroyed is still written again with the active key', async () => {
  const b = await box({ 'a.txt': 'text\n', 'b.txt': 'b\n' });
  await (await run(b)).engine.dispose();
  const next = Buffer.alloc(32, 9);
  b.keys.add(2, next);
  b.keys.setActive(2);
  await putCipher(b.repo, b.keys, 'b.txt', 'b\n', 2);
  const { engine } = startEngine(b, b.keys, { recordDir: b.record, recordQuietMs: NEVER, now });
  await engine.markUnavailable(1);
  await engine.initialLoad();
  await engine.fullRescan();
  expect(await decryptAt(b.repo, b.keys, 'a.txt')).toEqual({ text: 'text\n', version: 2 });
});

test('an engine that still runs after the next one started does not touch its record', async () => {
  const b = await box({ 'a.txt': 'a\n', 'b.txt': 'b\n' });
  const old = await run(b, { recordQuietMs: 0 });
  await vi.waitFor(async () => expect((await readText(await recordPath(b))).trimEnd().split('\n')).toHaveLength(3));
  const second = await run(b);
  // The old one syncs once more and only then stops.
  await putPlain(b.ws, 'a.txt', 'edited\n');
  old.engine.enqueueWorkspace('a.txt');
  await old.engine.idle();
  second.engine.enqueueWorkspace('a.txt');
  await second.engine.idle();
  await second.engine.dispose();
  await old.engine.dispose();

  await putCipher(b.repo, b.keys, 'a.txt', 'pulled\n');
  const { issues } = await run(b);
  expect((await sides(b)).ws).toEqual({ 'a.txt': 'pulled\n', 'b.txt': 'b\n' });
  expect(issues).toEqual([]);
});

test('a record that cannot be written stops the record, not the sync', async () => {
  const b = await box({ 'a.txt': 'a\n' });
  await fsp.writeFile(b.record, 'a file where the folder goes');
  const { engine, issues } = await run(b);
  await putPlain(b.ws, 'a.txt', 'edited\n');
  engine.enqueueWorkspace('a.txt');
  await engine.idle();
  await engine.dispose();
  expect((await sides(b)).repo).toEqual({ 'a.txt': 'edited\n' });
  expect(issues).toEqual([]);
  expect(await readText(b.record)).toBe('a file where the folder goes');
});

test.skipIf(process.platform === 'win32')('a link in place of the record folder is not followed', async () => {
  const b = await box({ 'a.txt': 'a\n' });
  const elsewhere = join(dirname(b.repo), 'elsewhere');
  await fsp.mkdir(elsewhere);
  await fsp.symlink(elsewhere, b.record);
  await (await run(b)).engine.dispose();
  expect(await fsp.readdir(elsewhere)).toEqual([]);
});

test('a workspace that cannot be looked at for the record is still loaded, and the old record is not left behind', async () => {
  const b = await synced({ 'a.txt': 'old\n' });
  const ws = join(b.ws, 'a.txt');
  const { fs } = faultyFs([{ method: 'lstat', match: (path) => path === ws, times: 1 }]);
  expect(await recordFiles(b)).toEqual(['record-1']);
  await (await run(b, { fs })).engine.dispose();
  expect(await recordFiles(b)).toEqual(['record-2']);
  const [head, ...lines] = (await readText(await recordPath(b))).trimEnd().split('\n');
  expect(JSON.parse(head)).toMatchObject({ lines: 0 });
  expect(lines).toHaveLength(1);
  await putCipher(b.repo, b.keys, 'a.txt', 'new\n');
  await run(b);
  expect((await sides(b)).ws).toEqual({ 'a.txt': 'new\n' });
});

describe('SyncRecord', () => {
  const file = (repoRel: string, n: number): SyncedFile => ({
    repoRel,
    plainHash: n.toString(16).padStart(64, '0'),
    cipherNonce: n.toString(16).padStart(24, '0'),
  });
  const open = (b: Box) => new SyncRecord({ dir: b.record, projectId: PROJECT_ID, workspaceRoot: b.ws });
  const read = (b: Box) => open(b).read();

  test('a save adds the changed files only, and the log is written anew before it grows without end', async () => {
    const b = await box();
    const record = open(b);
    expect(record.read()).toBeUndefined();
    const files = Array.from({ length: 500 }, (_, i) => file(`f${i}`, i));
    for (const f of files) record.set(f);
    record.begin();
    const path = await recordPath(b);
    const size = (await fsp.stat(path)).size;
    record.set(file('f1', 1000));
    record.save();
    expect((await fsp.stat(path)).size - size).toBeLessThan(400);
    expect(read(b)!.files).toEqual(expect.arrayContaining([file('f1', 1000), file('f2', 2)]));

    const all = files.map((f) => f.repoRel);
    for (let round = 1; round <= 8; round++) {
      record.changing(all);
      all.forEach((repoRel, i) => {
        record.set(file(repoRel, round * 1000 + i));
        record.agreed(repoRel);
      });
      record.save();
    }
    expect((await readText(path)).split('\n').length).toBeLessThan(2 * 500 + 1100);
    expect(read(b)!.files).toHaveLength(500);
    expect(read(b)!.files).toEqual(expect.arrayContaining([file('f1', 8001), file('f499', 8499)]));
  });

  test('a file about to change is out of the record at once and comes back once both sides agree', async () => {
    const b = await box();
    const record = open(b);
    record.set(file('a', 1));
    record.set(file('b', 2));
    record.begin();
    record.changing(['a', 'unknown']);
    expect(read(b)!.files).toEqual([file('b', 2)]);
    record.set(file('a', 3));
    record.save();
    expect(read(b)!.files).toEqual([file('b', 2)]);
    record.agreed('a');
    expect(record.pending()).toBe(true);
    record.save();
    expect(record.pending()).toBe(false);
    expect(read(b)!.files).toEqual([file('b', 2), file('a', 3)]);
    record.forget('b');
    expect(read(b)!.files).toEqual([file('a', 3)]);
  });

  test('after a failed write the record on disk is unusable', async () => {
    const b = await box();
    const record = open(b);
    record.set(file('a', 1));
    record.begin();
    const path = await recordPath(b);
    await fsp.rm(path);
    await fsp.mkdir(path);
    record.changing(['a']);
    record.save();
    expect(read(b)).toBeUndefined();
  });

  const noSpace = () => Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' });

  test('a withdrawal that cannot be added empties the record, which could still be read', async () => {
    const b = await box();
    const record = open(b);
    record.set(file('a', 1));
    record.begin();
    expect(read(b)!.files).toEqual([file('a', 1)]);
    vi.mocked(appendFileSync).mockImplementationOnce(() => {
      throw noSpace();
    });
    record.changing(['a']);
    expect(read(b)).toBeUndefined();
    // And nothing is kept from then on, also once there is room again.
    record.set(file('a', 2));
    record.agreed('a');
    record.save();
    expect(read(b)).toBeUndefined();
  });

  test('a whole write that fails half way leaves nothing behind that takes up room', async () => {
    const b = await box();
    const record = open(b);
    record.begin();
    // The next whole write, once the log has grown.
    const { writeFileSync: write } = await vi.importActual<typeof import('node:fs')>('node:fs');
    let cut = 0;
    vi.mocked(writeFileSync).mockImplementationOnce((path, data) => {
      cut = String(data).length / 2;
      write(path, String(data).slice(0, cut));
      throw noSpace();
    });
    const names = Array.from({ length: 100 }, (_, i) => `f${i}`);
    for (let round = 1; round <= 10; round++) {
      record.changing(names);
      for (const name of names) {
        record.set(file(name, round));
        record.agreed(name);
      }
      record.save();
    }
    expect(cut).toBeGreaterThan(0);
    expect(await recordFiles(b)).toEqual(['record-1']);
    expect(await readText(await recordPath(b))).toBe('');
  });
});
