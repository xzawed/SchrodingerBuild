import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import * as fsp from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, expect, test } from 'vitest';
import { encryptPath, parseHeader } from '@sbuild/crypto';
import { UNCONFIRMED_RECHECK_MS, UNCONFIRMED_TTL_MS, type SyncEngineOptions } from '../src/engine.js';
import { type SyncFs, nodeFs } from '../src/fs-util.js';
import type { KeyRing } from '../src/keyring.js';
import { type RepoWrite, type RepoWriteResult, type RepoWriter, directRepoWriter } from '../src/repo-writer.js';
import {
  type Pair,
  ScriptedWriter,
  cleanupAll,
  decryptAt,
  listTree,
  makeKeys,
  putCipher,
  putPlain,
  readOnlyRepoFs,
  readText,
  startEngine,
  tmpPair,
} from './helpers.js';

afterEach(cleanupAll);

const FIXED = new Date('2026-12-14T00:00:00Z');
const RECHECK_MS = 5;
type Put = Extract<RepoWrite, { op: 'put' }>;
const nonceOf = (data: Buffer) => parseHeader(data).nonce.toString('hex');
const puts = (writes: RepoWrite[]) => writes.filter((w): w is Put => w.op === 'put');
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

interface Rig {
  pair: Pair;
  keys: KeyRing;
  engine: ReturnType<typeof startEngine>['engine'];
  issues: ReturnType<typeof startEngine>['issues'];
  writer: ScriptedWriter;
  /** The writes the engine sent, in order (also those a custom writer answered). */
  sent: RepoWrite[];
  /** Makes a write for real, as the host would. */
  land(w: RepoWrite): Promise<void>;
  /** Moves the engine's clock. */
  advance(ms: number): void;
  /** Lets queued work and rechecks run. */
  settle(): Promise<void>;
  rel(plainRel: string): string;
  /** Runs once, between the engine's next `lstat` and `open` of a repo file: the host's write lands in that gap. */
  inGap(run: () => Promise<void>): void;
  /** Whether `inGap`'s action is still to run. */
  gapPending(): boolean;
}

/**
 * An engine on a read-only repo fs. `script` may answer a write itself (return a result) or let the scripted writer
 * answer it (return `undefined`); it sees each write in order with its index.
 */
async function rig(
  setup: (pair: Pair, keys: KeyRing) => Promise<void> = async () => undefined,
  script?: (w: RepoWrite, index: number, r: Rig) => Promise<RepoWriteResult | undefined>,
  overrides: Partial<SyncEngineOptions> = {},
): Promise<Rig> {
  const pair = await tmpPair();
  const keys = makeKeys();
  await setup(pair, keys);
  const writer = new ScriptedWriter(pair.repo);
  const direct = directRepoWriter(nodeFs, pair.repo);
  const sent: RepoWrite[] = [];
  let now = 1_000;
  let r!: Rig;
  let gap: (() => Promise<void>) | undefined;
  const base = readOnlyRepoFs(pair.repo);
  const open = (async (path: string, flags?: string | number, mode?: number) => {
    if (path.startsWith(pair.repo)) {
      const run = gap;
      gap = undefined;
      await run?.();
    }
    return base.open(path, flags, mode);
  }) as SyncFs['open'];
  const repoWriter: RepoWriter = {
    async apply(writes) {
      const out: RepoWriteResult[] = [];
      for (const w of writes) {
        sent.push(w);
        const own = script === undefined ? undefined : await script(w, sent.length - 1, r);
        out.push(own ?? (await writer.apply([w]))[0]);
      }
      return out;
    },
    removeTemps: () => writer.removeTemps(),
  };
  const { engine, issues } = startEngine(pair, keys, {
    fs: { ...base, open },
    repoWriter,
    // Windows can refuse to open a file for a while after its removal (over 300 ms on a busy CI runner), and the rechecks
    // read just then. Together longer than the product's own delays; only a failing read waits them out.
    retryDelaysMs: [10, 40, 160, 640, 2560],
    now: () => FIXED,
    clock: () => now,
    unconfirmedRecheckMs: RECHECK_MS,
    ...overrides,
  });
  r = {
    pair,
    keys,
    engine,
    issues,
    writer,
    sent,
    land: async (w) => {
      // The engine's rechecks read the file meanwhile; Windows refuses a rename over an open file (M7 spike S2), and
      // the host applier retries the same way.
      for (let attempt = 0; ; attempt++) {
        try {
          expect(await direct.apply([w])).toEqual([expect.objectContaining({ kind: 'ok' })]);
          return;
        } catch (err) {
          if (attempt >= 100 || !['EPERM', 'EACCES', 'EBUSY'].includes((err as { code?: string }).code ?? '')) throw err;
          await pause(10);
        }
      }
    },
    advance: (ms) => {
      now += ms;
    },
    settle: async () => {
      await engine.idle();
      await pause(RECHECK_MS * 6);
      await engine.idle();
    },
    rel: (plainRel) => encryptPath(keys.nameKey, plainRel),
    inGap: (run) => {
      gap = run;
    },
    gapPending: () => gap !== undefined,
  };
  await engine.initialLoad();
  return r;
}

/** A repo holding `a.txt` = `old\n`, loaded into the workspace. */
const withOld = (plainRel = 'a.txt') => async (pair: Pair, keys: KeyRing) => {
  await putCipher(pair.repo, keys, plainRel, 'old\n');
};

async function edit(r: Rig, plainRel: string, text: string): Promise<void> {
  await putPlain(r.pair.ws, plainRel, text);
  r.engine.enqueueWorkspace(plainRel);
  await r.engine.idle();
}

const settled = (r: Rig, plainRel = 'a.txt') => r.engine.settlePath({ plainRel, repoRel: r.rel(plainRel) });

test('the defaults follow the plan', () => {
  expect(UNCONFIRMED_TTL_MS).toBe(30_000);
  expect(UNCONFIRMED_RECHECK_MS).toBe(250);
});

test('an unconfirmed put moves the record to the new nonce', async () => {
  const r = await rig();
  r.writer.next({ kind: 'unconfirmed' });
  await edit(r, 'a.txt', 'a\n');

  expect(r.engine.stats().repoWrites).toBe(1);
  expect(await listTree(r.pair.repo)).toEqual([]);
  expect(await settled(r)).toBe('unsettled');

  // Already recorded: the same content is not sent again.
  r.engine.enqueueWorkspace('a.txt');
  await r.settle();
  expect(r.sent).toHaveLength(1);

  await r.land(r.sent[0]);
  r.engine.enqueueRepo(r.rel('a.txt'));
  await r.settle();
  expect(r.sent).toHaveLength(1);
  expect(await settled(r)).toBe('file');
  expect(r.issues).toEqual([]);
});

test('an echo that still reads the old nonce does not overwrite the workspace', async () => {
  const r = await rig(withOld());
  r.writer.next({ kind: 'unconfirmed' });
  await edit(r, 'a.txt', 'new\n');

  r.engine.enqueueRepo(r.rel('a.txt'));
  await r.settle();
  expect(await readText(join(r.pair.ws, 'a.txt'))).toBe('new\n');

  await r.land(r.sent[0]);
  await r.settle();
  expect(await readText(join(r.pair.ws, 'a.txt'))).toBe('new\n');
  expect(await settled(r)).toBe('file');
  expect(r.engine.stats().conflicts).toBe(0);
  expect(r.issues).toEqual([]);

  // The record is the unconfirmed write's: the next save expects its nonce.
  await edit(r, 'a.txt', 'newer\n');
  expect(puts(r.sent).at(-1)!.expect).toEqual({ kind: 'nonce', nonce: nonceOf(puts(r.sent)[0].data) });
});

test('a save while the old nonce still shows is written with the recorded nonce as expect and makes no conflict copy', async () => {
  const r = await rig(withOld());
  r.writer.next({ kind: 'unconfirmed' }, { kind: 'unconfirmed' });
  await edit(r, 'a.txt', 'v1\n');
  await edit(r, 'a.txt', 'v2\n');

  const [first, second] = puts(r.sent);
  expect(second.expect).toEqual({ kind: 'nonce', nonce: nonceOf(first.data) });
  expect(r.engine.stats().conflicts).toBe(0);
  expect(await listTree(r.pair.ws)).toEqual(['a.txt']);
  expect(r.issues).toEqual([]);
});

test('a file turned into a folder while its put is unconfirmed sends remove with the recorded nonce, then mkdir', async () => {
  const r = await rig(withOld('k'));
  r.writer.next({ kind: 'unconfirmed' }, { kind: 'ok' }, { kind: 'ok' }, { kind: 'ok' });
  await edit(r, 'k', 'v1\n');
  await fsp.unlink(join(r.pair.ws, 'k'));
  await putPlain(r.pair.ws, 'k/x.txt', 'x\n');
  r.engine.enqueueWorkspace('k');
  await r.engine.idle();

  const first = r.sent[0] as Put;
  expect(r.sent.map((w) => w.op)).toEqual(['put', 'remove', 'mkdir', 'put']);
  expect(r.sent[1]).toEqual({ op: 'remove', repoRel: r.rel('k'), nonce: nonceOf(first.data) });
  expect(r.sent[2]).toEqual({ op: 'mkdir', repoRel: r.rel('k') });
  expect(r.sent[3]).toMatchObject({ op: 'put', repoRel: r.rel('k/x.txt') });
  expect(r.engine.stats().repoDeletes).toBe(1);
});

test('a file turned into a folder whose remove answers changed sends no mkdir', async () => {
  const r = await rig(withOld('k'));
  r.writer.next({ kind: 'unconfirmed' }, { kind: 'changed' });
  await edit(r, 'k', 'v1\n');
  await fsp.unlink(join(r.pair.ws, 'k'));
  await putPlain(r.pair.ws, 'k/x.txt', 'x\n');
  r.engine.enqueueWorkspace('k');
  await r.engine.idle();

  expect(r.sent.map((w) => w.op)).toEqual(['put', 'remove']);
  expect(r.sent[1]).toEqual({ op: 'remove', repoRel: r.rel('k'), nonce: nonceOf((r.sent[0] as Put).data) });
  expect(r.engine.stats().repoDeletes).toBe(0);
});

test('a folder turned into a file while a put below it is unconfirmed sends the removes with the recorded nonces, then the file', async () => {
  const r = await rig(async (pair, keys) => {
    await putCipher(pair.repo, keys, 'k/x.txt', 'old\n');
    await putCipher(pair.repo, keys, 'k/y.txt', 'y\n');
  });
  r.writer.next({ kind: 'unconfirmed' });
  await edit(r, 'k/x.txt', 'v1\n');
  const first = r.sent[0] as Put;
  await fsp.rm(join(r.pair.ws, 'k'), { recursive: true });
  await putPlain(r.pair.ws, 'k', 'now a file\n');
  // The host applies all of it, and none of it shows in the container yet.
  r.writer.next({ kind: 'unconfirmed' }, { kind: 'unconfirmed' }, { kind: 'unconfirmed', levels: 1 }, { kind: 'unconfirmed' });
  r.engine.enqueueWorkspace('k');
  await r.engine.idle();

  const sent = r.sent.slice(1);
  expect(sent.map((w) => w.op)).toEqual(['remove', 'remove', 'prune', 'put']);
  expect(sent).toContainEqual({ op: 'remove', repoRel: r.rel('k/x.txt'), nonce: nonceOf(first.data) });
  expect(sent.at(-1)).toMatchObject({ op: 'put', repoRel: r.rel('k'), expect: { kind: 'absent' } });

  for (const w of [first, ...sent]) await r.land(w);
  await r.settle();
  expect(r.issues).toEqual([]);
  expect(await listTree(r.pair.ws)).toEqual(['k']);
  expect((await decryptAt(r.pair.repo, r.keys, 'k')).text).toBe('now a file\n');
  expect(await settled(r, 'k')).toBe('file');
});

test('a folder the repo made a file of is kept beside it while a put below it does not show yet', async () => {
  const r = await rig(withOld('k/x.txt'));
  r.writer.next({ kind: 'unconfirmed' });
  await edit(r, 'k/new.txt', 'mine\n');
  await fsp.rm(join(r.pair.repo, r.rel('k')), { recursive: true });
  await putCipher(r.pair.repo, r.keys, 'k', 'now a file\n');
  r.engine.enqueueRepo(r.rel('k'));
  await r.settle();

  const copy = 'k.sbuild-conflict-20261214T000000Z';
  expect(r.issues).toEqual([{ code: 'CONFLICT', plainRel: 'k' }]);
  expect(await listTree(r.pair.ws)).toEqual(['k', `${copy}/new.txt`, `${copy}/x.txt`]);
  expect((await decryptAt(r.pair.repo, r.keys, `${copy}/new.txt`)).text).toBe('mine\n');
});

test('a workspace delete while an unconfirmed put shows the old nonce removes the file with the recorded nonce', async () => {
  const r = await rig(withOld());
  r.writer.next({ kind: 'unconfirmed' }, { kind: 'ok' });
  await edit(r, 'a.txt', 'v1\n');
  await fsp.unlink(join(r.pair.ws, 'a.txt'));
  r.engine.enqueueWorkspace('a.txt');
  await r.settle();

  expect(r.sent[1]).toEqual({ op: 'remove', repoRel: r.rel('a.txt'), nonce: nonceOf((r.sent[0] as Put).data) });
  expect(r.engine.stats().repoDeletes).toBe(1);
  // The record is gone: the old file still in the repo is not brought back as an edit of a synced file.
  expect(existsSync(join(r.pair.ws, 'a.txt'))).toBe(false);
});

test('an unconfirmed new file that is not visible yet is not deleted from the workspace', async () => {
  const r = await rig();
  r.writer.next({ kind: 'unconfirmed' });
  await edit(r, 'd/a.txt', 'a\n');

  // An echo for the folder: the repo has no `d` yet, so the reverse pass looks at the records under it.
  r.engine.enqueueRepo(r.rel('d'));
  await r.settle();
  expect(await readText(join(r.pair.ws, 'd', 'a.txt'))).toBe('a\n');

  await r.land(r.sent[0]);
  r.engine.enqueueRepo(r.rel('d'));
  await r.settle();
  expect(await readText(join(r.pair.ws, 'd', 'a.txt'))).toBe('a\n');
  expect(await settled(r, 'd/a.txt')).toBe('file');
  expect(r.issues).toEqual([]);

  await edit(r, 'd/a.txt', 'b\n');
  expect(puts(r.sent).at(-1)!.expect).toEqual({ kind: 'nonce', nonce: nonceOf(puts(r.sent)[0].data) });
});

test('an unconfirmed new folder that is not visible yet is not pruned from the workspace', async () => {
  const r = await rig();
  r.writer.next({ kind: 'unconfirmed' });
  await fsp.mkdir(join(r.pair.ws, 'e'));
  r.engine.enqueueWorkspace('e');
  await r.engine.idle();
  expect(r.sent).toEqual([{ op: 'mkdir', repoRel: r.rel('e') }]);

  r.engine.enqueueRepo(r.rel('e'));
  await r.settle();
  expect(existsSync(join(r.pair.ws, 'e'))).toBe(true);

  await r.land(r.sent[0]);
  r.engine.enqueueRepo(r.rel('e'));
  await r.settle();
  expect(existsSync(join(r.pair.ws, 'e'))).toBe(true);
});

test('an unconfirmed prune does not recreate the workspace folder', async () => {
  const r = await rig(withOld('e/a.txt'));
  r.writer.next('real', { kind: 'unconfirmed', levels: 1 });
  await fsp.rm(join(r.pair.ws, 'e'), { recursive: true });
  r.engine.enqueueWorkspace('e');
  await r.engine.idle();
  expect(r.sent.map((w) => w.op)).toEqual(['remove', 'prune']);
  expect(existsSync(join(r.pair.repo, r.rel('e')))).toBe(true);

  r.engine.enqueueRepo(r.rel('e'));
  await r.settle();
  expect(existsSync(join(r.pair.ws, 'e'))).toBe(false);

  await r.land(r.sent[1]);
  r.engine.enqueueRepo(r.rel('e'));
  await r.settle();
  expect(existsSync(join(r.pair.ws, 'e'))).toBe(false);
});

test('a prune with levels 0 leaves no memory', async () => {
  const r = await rig(withOld('e/a.txt'));
  r.writer.next('real', { kind: 'unconfirmed', levels: 0 });
  await fsp.rm(join(r.pair.ws, 'e'), { recursive: true });
  r.engine.enqueueWorkspace('e');
  await r.engine.idle();

  // The folder still in the repo is judged as before: it comes back to the workspace.
  r.engine.enqueueRepo(r.rel('e'));
  await r.engine.idle();
  expect(existsSync(join(r.pair.ws, 'e'))).toBe(true);
});

test('settlePath is unsettled while a write is unconfirmed', async () => {
  const r = await rig(withOld());
  r.writer.next({ kind: 'unconfirmed' });
  await edit(r, 'a.txt', 'new\n');

  expect(await settled(r)).toBe('unsettled');
  await r.land(r.sent[0]);
  expect(await settled(r)).toBe('file');
});

test('writeMergeResult is stale while a write is unconfirmed, before it reads or catches up with the repo', async () => {
  const r = await rig(withOld());
  const base = await fsp.readFile(join(r.pair.repo, r.rel('a.txt')));
  r.writer.next({ kind: 'unconfirmed' });
  await edit(r, 'a.txt', 'new\n');

  const outcome = await r.engine.writeMergeResult({
    plainRel: 'a.txt',
    repoRel: r.rel('a.txt'),
    baseCipher: base,
    text: Buffer.from('<<<<<<< merged\n'),
  });

  expect(outcome).toBe('stale');
  expect(r.sent).toHaveLength(1);
  expect(await readText(join(r.pair.ws, 'a.txt'))).toBe('new\n');
  expect(r.engine.stats().workspaceWrites).toBe(1);
});

test('rekey counts changed while a write is unconfirmed', async () => {
  const r = await rig(withOld());
  r.writer.next({ kind: 'unconfirmed' });
  await edit(r, 'a.txt', 'new\n');
  await r.engine.addKey(2, randomBytes(32));
  r.engine.setActive(2);

  expect(await r.engine.rekeyRepo()).toMatchObject({ rewritten: 0, changed: 1, failed: 0 });
  expect(r.sent).toHaveLength(1);
});

test('an unanswered put that shows later is adopted without a conflict copy', async () => {
  // The first put does not answer; the host applies it late, right before the retry reaches it. Meanwhile the
  // workspace changes again.
  const r = await rig(withOld(), async (w, index, rig) => {
    if (index === 0) return { kind: 'unanswered' };
    if (index === 1) {
      await rig.land(rig.sent[0]);
      await putPlain(rig.pair.ws, 'a.txt', 'v2\n');
    }
    return undefined;
  });
  const old = nonceOf(await fsp.readFile(join(r.pair.repo, r.rel('a.txt'))));
  await edit(r, 'a.txt', 'v1\n');
  await r.settle();
  r.engine.enqueueWorkspace('a.txt');
  await r.settle();

  const sent = puts(r.sent);
  const first = nonceOf(sent[0].data);
  // The retry expected the recorded (old) nonce and found the late write.
  expect(sent[1].expect).toEqual({ kind: 'nonce', nonce: old });
  // The later change went out with the adopted nonce as expect.
  expect(sent.at(-1)!.expect).toEqual({ kind: 'nonce', nonce: first });
  expect((await decryptAt(r.pair.repo, r.keys, 'a.txt')).text).toBe('v2\n');
  expect(r.engine.stats().conflicts).toBe(0);
  expect(await listTree(r.pair.ws)).toEqual(['a.txt']);
  expect(r.issues).toEqual([]);
});

for (const shown of [0, 1] as const) {
  test(`two unanswered puts in a row: whichever nonce shows is adopted without a conflict copy (${shown === 0 ? 'the first' : 'the second'})`, async () => {
    const r = await rig(withOld());
    r.writer.next({ kind: 'unanswered' }, { kind: 'unanswered' }, { kind: 'changed' });
    await edit(r, 'a.txt', 'v1\n');
    const sent = puts(r.sent);
    expect(sent).toHaveLength(3);

    await r.land(sent[shown]);
    await putPlain(r.pair.ws, 'a.txt', 'v2\n');
    r.engine.enqueueRepo(r.rel('a.txt'));
    r.engine.enqueueWorkspace('a.txt');
    await r.settle();

    // The first put after the three is the one adopting decides. Not the last: the workspace job the adoption queues
    // may read a.txt while putPlain is still writing it (truncate, then write) and send that content first; the next
    // put then expects that put's nonce (seen in CI, about 1 run in 50 under load).
    const next = puts(r.sent)[3];
    expect(next.expect).toEqual({ kind: 'nonce', nonce: nonceOf(sent[shown].data) });
    expect((await decryptAt(r.pair.repo, r.keys, 'a.txt')).text).toBe('v2\n');
    expect(r.engine.stats().conflicts).toBe(0);
    expect(await listTree(r.pair.ws)).toEqual(['a.txt']);
  });
}

test('adopting an earlier mark keeps the marks sent after it', async () => {
  const r = await rig(withOld());
  r.writer.next({ kind: 'unconfirmed' }, { kind: 'unconfirmed' });
  await edit(r, 'a.txt', 'v1\n');
  await edit(r, 'a.txt', 'v2\n');
  const [first, second] = puts(r.sent);

  await r.land(first);
  r.engine.enqueueRepo(r.rel('a.txt'));
  await r.settle();
  // The record stays at the second nonce and the path is still waiting for it.
  expect(await settled(r)).toBe('unsettled');
  expect(await readText(join(r.pair.ws, 'a.txt'))).toBe('v2\n');

  await r.land(second);
  r.engine.enqueueRepo(r.rel('a.txt'));
  await r.settle();
  expect(await settled(r)).toBe('file');
  expect(r.sent).toHaveLength(2);
  expect(r.engine.stats().conflicts).toBe(0);
});

test('the retry of an unanswered put reaches the writer within the same fullRescan', async () => {
  const r = await rig(withOld());
  const old = nonceOf(await fsp.readFile(join(r.pair.repo, r.rel('a.txt'))));
  await putPlain(r.pair.ws, 'a.txt', 'new\n');
  r.writer.next({ kind: 'unanswered' });

  await r.engine.fullRescan();

  const sent = puts(r.sent);
  expect(sent).toHaveLength(2);
  expect(sent[1].expect).toEqual({ kind: 'nonce', nonce: old });
  expect((await decryptAt(r.pair.repo, r.keys, 'a.txt')).text).toBe('new\n');
});

test('adopting a write queues the workspace path', async () => {
  const r = await rig();
  r.writer.next({ kind: 'unconfirmed' });
  await edit(r, 'a.txt', 'v1\n');
  // Changed again, with its watcher event lost.
  await putPlain(r.pair.ws, 'a.txt', 'v2\n');

  await r.land(r.sent[0]);
  r.engine.enqueueRepo(r.rel('a.txt'));
  await r.settle();

  expect(puts(r.sent)).toHaveLength(2);
  expect((await decryptAt(r.pair.repo, r.keys, 'a.txt')).text).toBe('v2\n');
});

test('an ok result drops an older memory at the same path', async () => {
  const r = await rig(withOld());
  r.writer.next({ kind: 'unconfirmed' }, { kind: 'ok' });
  await edit(r, 'a.txt', 'v1\n');
  await edit(r, 'a.txt', 'v2\n');

  // Nothing was written: the repo still shows the old file, and without a memory it is taken as before.
  r.engine.enqueueRepo(r.rel('a.txt'));
  await r.engine.idle();
  expect(await readText(join(r.pair.ws, 'a.txt'))).toBe('old\n');
});

test('no memory is kept for ok results', async () => {
  const r = await rig(withOld());
  const old = await fsp.readFile(join(r.pair.repo, r.rel('a.txt')));
  await edit(r, 'a.txt', 'new\n');
  expect(r.sent).toHaveLength(1);

  // Git puts the old file back: taken at once, no wait for a memory.
  await fsp.writeFile(join(r.pair.repo, r.rel('a.txt')), old);
  r.engine.enqueueRepo(r.rel('a.txt'));
  await r.engine.idle();
  expect(await readText(join(r.pair.ws, 'a.txt'))).toBe('old\n');
});

test('after the memory expires an old nonce that keeps showing is taken from the repo as before', async () => {
  const r = await rig(withOld());
  r.writer.next({ kind: 'unconfirmed' });
  await edit(r, 'a.txt', 'new\n');

  r.engine.enqueueRepo(r.rel('a.txt'));
  await r.settle();
  expect(await readText(join(r.pair.ws, 'a.txt'))).toBe('new\n');

  r.advance(UNCONFIRMED_TTL_MS + 1);
  r.engine.enqueueRepo(r.rel('a.txt'));
  await r.settle();
  expect(await readText(join(r.pair.ws, 'a.txt'))).toBe('old\n');
});

test('a third nonce clears the memory and is judged as before', async () => {
  const r = await rig(withOld());
  r.writer.next({ kind: 'unconfirmed' });
  await edit(r, 'a.txt', 'new\n');

  await putCipher(r.pair.repo, r.keys, 'a.txt', 'theirs\n');
  r.engine.enqueueRepo(r.rel('a.txt'));
  await r.engine.idle();

  expect(await readText(join(r.pair.ws, 'a.txt'))).toBe('theirs\n');
  expect(r.engine.stats().conflicts).toBe(0);
});

test('a new file written and removed before either shows is not brought back when the put shows', async () => {
  const r = await rig();
  r.writer.next({ kind: 'unconfirmed' }, { kind: 'unconfirmed' });
  await edit(r, 'a.txt', 'a\n');
  await fsp.unlink(join(r.pair.ws, 'a.txt'));
  r.engine.enqueueWorkspace('a.txt');
  await r.settle();
  expect(r.sent.map((w) => w.op)).toEqual(['put', 'remove']);

  // The repo shows nothing: that is what it showed before both writes, not the remove having shown.
  r.engine.enqueueRepo(r.rel('a.txt'));
  await r.settle();
  await r.land(r.sent[0]);
  r.engine.enqueueRepo(r.rel('a.txt'));
  await r.settle();
  expect(existsSync(join(r.pair.ws, 'a.txt'))).toBe(false);

  await r.land(r.sent[1]);
  r.engine.enqueueRepo(r.rel('a.txt'));
  await r.settle();
  expect(existsSync(join(r.pair.ws, 'a.txt'))).toBe(false);
  expect(await listTree(r.pair.repo)).toEqual([]);
  expect(r.engine.stats().conflicts).toBe(0);
  expect(r.issues).toEqual([]);
});

test('of two remembered marks that look the same, the earlier one is adopted', async () => {
  const r = await rig();
  r.writer.next({ kind: 'unconfirmed' }, { kind: 'unconfirmed' }, { kind: 'unconfirmed' }, { kind: 'unconfirmed' });
  const removeInWorkspace = async () => {
    await fsp.unlink(join(r.pair.ws, 'a.txt'));
    r.engine.enqueueWorkspace('a.txt');
    await r.engine.idle();
  };
  // put, remove, put, remove: the file is absent after the second and after the fourth.
  await edit(r, 'a.txt', 'a\n');
  await removeInWorkspace();
  await edit(r, 'a.txt', 'b\n');
  await removeInWorkspace();
  expect(r.sent.map((w) => w.op)).toEqual(['put', 'remove', 'put', 'remove']);

  for (const [i, w] of r.sent.slice(0, 3).entries()) {
    await r.land(w);
    r.engine.enqueueRepo(r.rel('a.txt'));
    await r.settle();
    // After the first remove shows, the second put may still show: it is not brought into the workspace.
    expect(existsSync(join(r.pair.ws, 'a.txt')), `after write ${i}`).toBe(false);
  }
  await r.land(r.sent[3]);
  r.engine.enqueueRepo(r.rel('a.txt'));
  await r.settle();
  expect(existsSync(join(r.pair.ws, 'a.txt'))).toBe(false);
  expect(await listTree(r.pair.repo)).toEqual([]);
  expect(r.engine.stats().conflicts).toBe(0);
  expect(r.issues).toEqual([]);
});

test('a remove that lands while the repo is being read is not taken for a change by someone else', async () => {
  // No recheck during the test: only the reads below look at the repo.
  const r = await rig(undefined, undefined, { unconfirmedRecheckMs: 60_000 });
  r.writer.next({ kind: 'unconfirmed' }, { kind: 'unconfirmed' }, { kind: 'unconfirmed' }, { kind: 'unconfirmed' });
  const look = async () => {
    r.engine.enqueueRepo(r.rel('a.txt'));
    await r.engine.idle();
  };
  for (const text of ['a\n', 'b\n']) {
    await edit(r, 'a.txt', text);
    await fsp.unlink(join(r.pair.ws, 'a.txt'));
    r.engine.enqueueWorkspace('a.txt');
    await r.engine.idle();
  }
  expect(r.sent.map((w) => w.op)).toEqual(['put', 'remove', 'put', 'remove']);

  await r.land(r.sent[0]);
  await look();
  r.inGap(() => r.land(r.sent[1]));
  await look();
  expect(r.gapPending()).toBe(false);

  // The second put shows; its remove is still on its way: the deleted file is not brought back.
  await r.land(r.sent[2]);
  await look();
  expect(existsSync(join(r.pair.ws, 'a.txt'))).toBe(false);
  await r.land(r.sent[3]);
  await look();
  expect(existsSync(join(r.pair.ws, 'a.txt'))).toBe(false);
  expect(r.engine.stats().conflicts).toBe(0);
  expect(r.issues).toEqual([]);
});

test('a file made again stays in the workspace when its remove lands while the repo is being read', async () => {
  const r = await rig(withOld(), undefined, { unconfirmedRecheckMs: 60_000 });
  r.writer.next({ kind: 'unconfirmed' }, { kind: 'unconfirmed' });
  await fsp.unlink(join(r.pair.ws, 'a.txt'));
  r.engine.enqueueWorkspace('a.txt');
  await r.engine.idle();
  await edit(r, 'a.txt', 'again\n');
  expect(r.sent.map((w) => w.op)).toEqual(['remove', 'put']);

  r.inGap(() => r.land(r.sent[0]));
  r.engine.enqueueRepo(r.rel('a.txt'));
  await r.engine.idle();
  expect(r.gapPending()).toBe(false);
  expect(await readText(join(r.pair.ws, 'a.txt'))).toBe('again\n');

  await r.land(r.sent[1]);
  r.engine.enqueueRepo(r.rel('a.txt'));
  await r.engine.idle();
  expect(await readText(join(r.pair.ws, 'a.txt'))).toBe('again\n');
  expect(await settled(r)).toBe('file');
  expect(r.engine.stats().workspaceDeletes).toBe(0);
  expect(r.issues).toEqual([]);
});

test('a repo file that never reads as ciphertext still clears the memory', async () => {
  const r = await rig(withOld(), undefined, { unconfirmedRecheckMs: 60_000 });
  r.writer.next({ kind: 'unconfirmed' });
  await edit(r, 'a.txt', 'new\n');
  await fsp.writeFile(join(r.pair.repo, r.rel('a.txt')), 'plain');
  r.engine.enqueueRepo(r.rel('a.txt'));
  await r.engine.idle();
  expect(r.issues).toEqual([{ code: 'NOT_ENCRYPTED', repoRel: r.rel('a.txt') }]);
  expect(await readText(join(r.pair.ws, 'a.txt'))).toBe('new\n');
});

test('a folder made and deleted before its mkdir shows is not made again in the workspace', async () => {
  // No recheck during the test: the repo watcher's event is what reads the folder first.
  const r = await rig(undefined, undefined, { unconfirmedRecheckMs: 60_000 });
  r.writer.next({ kind: 'unconfirmed' });
  await fsp.mkdir(join(r.pair.ws, 'e'));
  r.engine.enqueueWorkspace('e');
  await r.engine.idle();
  await fsp.rmdir(join(r.pair.ws, 'e'));
  r.engine.enqueueWorkspace('e');
  await r.engine.idle();

  await r.land(r.sent[0]);
  r.engine.enqueueRepo(r.rel('e'));
  await r.engine.idle();

  expect(existsSync(join(r.pair.ws, 'e'))).toBe(false);
  expect(r.sent.map((w) => w.op)).toEqual(['mkdir', 'prune']);
  expect(existsSync(join(r.pair.repo, r.rel('e')))).toBe(false);
  expect(r.issues).toEqual([]);
});

test('an ignored tracked file removed and made again before the remove shows is not written back', async () => {
  const r = await rig(async (pair, keys) => {
    await putCipher(pair.repo, keys, '.gitignore', 'build/\n');
    await putCipher(pair.repo, keys, 'build/x.txt', 'x\n');
  });
  expect(await readText(join(r.pair.ws, 'build', 'x.txt'))).toBe('x\n');
  r.writer.next({ kind: 'unconfirmed' });
  await fsp.unlink(join(r.pair.ws, 'build', 'x.txt'));
  r.engine.enqueueWorkspace('build/x.txt');
  await r.engine.idle();
  // The remove, and the prune of its folder (not empty: the host answers ok, 0 levels).
  expect(r.sent.map((w) => w.op)).toEqual(['remove', 'prune']);

  // The repo still shows the file, but the remove was taken: the path is no longer tracked, so it stays ignored.
  await putPlain(r.pair.ws, 'build/x.txt', 'again\n');
  r.engine.enqueueWorkspace('build/x.txt');
  await r.settle();
  expect(r.sent.map((w) => w.op)).toEqual(['remove', 'prune']);
  expect(r.issues).toEqual([]);
});
