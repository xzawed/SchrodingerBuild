import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import * as fsp from 'node:fs/promises';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, test } from 'vitest';
import { encryptFile, encryptPath, parseHeader } from '@sbuild/crypto';
import { MAX_REPO_OPS, type RepoApplyArgs, type RepoOp, type RepoOpResult } from '@sbuild/ext-protocol';
import { type RepoWrite, type RepoWriteResult, directRepoWriter, nodeFs } from '@sbuild/sync';
import {
  HostRepoWriter,
  REPO_APPLY_TIMEOUT_MS,
  REPO_BATCH_BYTES,
  REPO_BATCH_OPS,
  VISIBLE_POLL_MS,
  VISIBLE_WAIT_MS,
  callHost,
  type HostAnswer,
} from '../src/host-repo-writer.js';

const PROJECT = '0123abcd-4567-89ab-cdef-0123456789ab';
const NAME_KEY = Buffer.alloc(32, 7);
const DEK = Buffer.alloc(32, 9);

const temps: string[] = [];
afterEach(async () => {
  for (const dir of temps.splice(0)) await rm(dir, { recursive: true, force: true, maxRetries: 3 });
});

async function tempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  temps.push(dir);
  return dir;
}

const enc = (plainRel: string) => encryptPath(NAME_KEY, plainRel);
const cipher = (text: string) => encryptFile({ key: DEK, projectId: PROJECT, dekVersion: 1, relPath: 'x', plaintext: Buffer.from(text) });
const nonceOf = (data: Buffer) => parseHeader(data).nonce.toString('hex');
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Like the real host (repo-apply.ts, RENAME_RETRY_MS), the fake one tries a rename again: Windows refuses to replace a
 * file while the writer under test is reading it.
 */
const hostFs: typeof nodeFs = {
  ...nodeFs,
  async rename(from, to) {
    for (let attempt = 0; ; attempt++) {
      try {
        return await nodeFs.rename(from, to);
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code ?? '';
        if (!['EPERM', 'EBUSY', 'EACCES'].includes(code) || attempt >= 20) throw err;
        await sleep(10);
      }
    }
  },
};

interface Host {
  /** Every call's arguments, as sent. */
  calls: RepoApplyArgs[];
  /** The bytes of each put's outbox entry when the call came. */
  staged: Buffer[];
  /** How the next calls answer; default: apply now. */
  mode: 'apply' | 'late' | 'never' | 'hang';
  lateMs: number;
  /** Applied late writes, settled. */
  landed: Promise<unknown>[];
}

/**
 * A UI extension over a temp `/repo`: reads each put's outbox entry, applies the ops with the direct writer (the same
 * checks), deletes the entries and answers. `late` answers `ok` first and applies after `lateMs`; `never` answers `ok`
 * and applies nothing; `hang` never answers.
 */
function fakeHost(outbox: string, repo: string): Host & { call(args: RepoApplyArgs): Promise<HostAnswer> } {
  const writer = directRepoWriter(hostFs, repo);
  const host: Host & { call(args: RepoApplyArgs): Promise<HostAnswer> } = {
    calls: [],
    staged: [],
    mode: 'apply',
    lateMs: 30,
    landed: [],
    async call(args) {
      host.calls.push(structuredClone(args));
      // A host that never answers, before it reads anything.
      if (host.mode === 'hang') return new Promise<HostAnswer>(() => undefined);
      const writes: RepoWrite[] = [];
      for (const op of args.ops) {
        if (op.op === 'put') {
          const data = await readFile(join(outbox, op.entry));
          host.staged.push(data);
          await fsp.unlink(join(outbox, op.entry));
          writes.push({ op: 'put', repoRel: op.path, data, expect: op.expect });
        } else if (op.op === 'remove') {
          writes.push({ op: 'remove', repoRel: op.path, nonce: op.expect.nonce });
        } else {
          writes.push({ op: op.op, repoRel: op.path });
        }
      }
      const toOp = (r: RepoWriteResult): RepoOpResult =>
        r.kind === 'ok' ? (r.levels === undefined ? { kind: 'ok' } : { kind: 'ok', levels: r.levels }) : (r as RepoOpResult);
      if (host.mode === 'apply') return { kind: 'answer', value: { results: (await writer.apply(writes)).map(toOp) } };
      // Answered before the repo shows it. The levels a prune will remove are what the test set up.
      const levels = writes.map((w) => (w.op === 'prune' ? pruneLevels.get(w.repoRel) ?? 0 : undefined));
      if (host.mode === 'late') host.landed.push(sleep(host.lateMs).then(() => writer.apply(writes)));
      return { kind: 'answer', value: { results: levels.map((l) => (l === undefined ? { kind: 'ok' } : { kind: 'ok', levels: l })) } };
    },
  };
  return host;
}

/** For `late` and `never`: how many folders each prune is said to remove. */
const pruneLevels = new Map<string, number>();

async function rig(opts: { visibleWaitMs?: number; fs?: typeof nodeFs } = {}) {
  const outbox = await tempDir('sbuild-hrw-outbox-');
  const repo = await tempDir('sbuild-hrw-repo-');
  const host = fakeHost(outbox, repo);
  const writer = new HostRepoWriter({
    outboxRoot: outbox,
    repoRoot: repo,
    call: (args) => host.call(args),
    visibleWaitMs: opts.visibleWaitMs ?? 1_000,
    visiblePollMs: 5,
    ...(opts.fs === undefined ? {} : { fs: opts.fs }),
  });
  return { outbox, repo, host, writer, at: (repoRel: string) => join(repo, ...repoRel.split('/')) };
}

test('the plan values', () => {
  expect(REPO_APPLY_TIMEOUT_MS).toBe(30_000);
  expect(VISIBLE_WAIT_MS).toBe(250);
  expect(VISIBLE_POLL_MS).toBe(25);
  expect(REPO_BATCH_OPS).toBe(64);
  expect(REPO_BATCH_BYTES).toBe(32 * 1024 * 1024);
});

test('put writes the ciphertext to the outbox and sends only the path, the entry id and the expect', async () => {
  const r = await rig();
  const data = cipher('a');

  expect(await r.writer.apply([{ op: 'put', repoRel: enc('a'), data, expect: { kind: 'absent' } }])).toEqual([{ kind: 'ok' }]);

  expect(r.host.calls).toHaveLength(1);
  const [op] = r.host.calls[0].ops as Array<RepoOp & { entry: string }>;
  expect(Object.keys(op).sort()).toEqual(['entry', 'expect', 'op', 'path']);
  expect(op).toMatchObject({ op: 'put', path: enc('a'), expect: { kind: 'absent' } });
  expect(op.entry).toMatch(/^[0-9a-f]{32}$/);
  // The bytes went through the outbox, not the command.
  expect(r.host.staged[0].equals(data)).toBe(true);
  expect(JSON.stringify(r.host.calls)).not.toContain(data.toString('base64').slice(0, 16));
  expect((await readFile(r.at(enc('a')))).equals(data)).toBe(true);
  expect(await readdir(r.outbox)).toEqual([]);
});

test('ok is returned only once the new nonce shows in the repo', async () => {
  const r = await rig({ visibleWaitMs: 2_000 });
  const old = cipher('old');
  await writeFile(r.at(enc('a')), old);
  const data = cipher('new');
  r.host.mode = 'late';
  r.host.lateMs = 60;

  const result = await r.writer.apply([{ op: 'put', repoRel: enc('a'), data, expect: { kind: 'nonce', nonce: nonceOf(old) } }]);

  expect(result).toEqual([{ kind: 'ok' }]);
  // Seen when it returned: the late write had landed.
  expect(nonceOf(await readFile(r.at(enc('a'))))).toBe(nonceOf(data));
  await Promise.all(r.host.landed);
});

test('a write that does not show within the wait is unconfirmed', async () => {
  const r = await rig({ visibleWaitMs: 40 });
  r.host.mode = 'never';
  const started = performance.now();

  expect(await r.writer.apply([{ op: 'put', repoRel: enc('a'), data: cipher('a'), expect: { kind: 'absent' } }])).toEqual([
    { kind: 'unconfirmed' },
  ]);
  expect(performance.now() - started).toBeGreaterThanOrEqual(35);
});

test('remove, mkdir and prune wait for their own visible state', async () => {
  const r = await rig({ visibleWaitMs: 2_000 });
  const data = cipher('x');
  await writeFile(r.at(enc('f')), data);
  await mkdir(r.at(enc('p/q')), { recursive: true });
  pruneLevels.set(enc('p/q'), 2);
  r.host.mode = 'late';
  r.host.lateMs = 40;
  const writes: RepoWrite[] = [
    { op: 'remove', repoRel: enc('f'), nonce: nonceOf(data) },
    { op: 'mkdir', repoRel: enc('m/n') },
    { op: 'prune', repoRel: enc('p/q') },
  ];

  expect(await r.writer.apply(writes)).toEqual([{ kind: 'ok' }, { kind: 'ok' }, { kind: 'ok', levels: 2 }]);
  expect(existsSync(r.at(enc('f')))).toBe(false);
  expect(existsSync(r.at(enc('m/n')))).toBe(true);
  expect(existsSync(r.at(enc('p')))).toBe(false);
  await Promise.all(r.host.landed);

  // Nothing lands: each is unconfirmed, and its levels still go back. A prune of 0 levels has nothing to wait for.
  const s = await rig({ visibleWaitMs: 40 });
  await writeFile(s.at(enc('f')), data);
  await mkdir(s.at(enc('p/q')), { recursive: true });
  await mkdir(s.at(enc('z')));
  pruneLevels.set(enc('z'), 0);
  s.host.mode = 'never';
  expect(await s.writer.apply([...writes, { op: 'prune', repoRel: enc('z') }])).toEqual([
    { kind: 'unconfirmed' },
    { kind: 'unconfirmed' },
    { kind: 'unconfirmed', levels: 2 },
    { kind: 'ok', levels: 0 },
  ]);
});

test('a prune is visible only when every folder it removed is gone', async () => {
  const r = await rig({ visibleWaitMs: 40 });
  await mkdir(r.at(enc('p/q')), { recursive: true });
  pruneLevels.set(enc('p/q'), 2);
  r.host.mode = 'never';
  // Only the start folder went: the parent still shows.
  await fsp.rmdir(r.at(enc('p/q')));
  expect(await r.writer.apply([{ op: 'prune', repoRel: enc('p/q') }])).toEqual([{ kind: 'unconfirmed', levels: 2 }]);
});

test('a call that does not answer in time maps every write to unanswered', async () => {
  const outbox = await tempDir('sbuild-hrw-outbox-');
  const repo = await tempDir('sbuild-hrw-repo-');
  const writer = new HostRepoWriter({ outboxRoot: outbox, repoRoot: repo, call: async () => ({ kind: 'timeout' }) });
  expect(
    await writer.apply([
      { op: 'put', repoRel: enc('a'), data: cipher('a'), expect: { kind: 'absent' } },
      { op: 'mkdir', repoRel: enc('d') },
    ]),
  ).toEqual([{ kind: 'unanswered' }, { kind: 'unanswered' }]);

  // callHost: no answer in time, a rejection, a throw, an answer.
  expect(await callHost(() => new Promise(() => undefined), 20)).toEqual({ kind: 'timeout' });
  expect(await callHost(() => Promise.reject(new Error('x')), 1_000)).toEqual({ kind: 'error' });
  expect(
    await callHost(() => {
      throw new Error('x');
    }, 1_000),
  ).toEqual({ kind: 'error' });
  expect(await callHost(async () => ({ results: [] }), 1_000)).toEqual({ kind: 'answer', value: { results: [] } });
});

test('an invalid answer maps every write to rejected and a malformed answer to failed', async () => {
  const outbox = await tempDir('sbuild-hrw-outbox-');
  const repo = await tempDir('sbuild-hrw-repo-');
  const writes: RepoWrite[] = [
    { op: 'mkdir', repoRel: enc('d') },
    { op: 'mkdir', repoRel: enc('e') },
  ];
  const answering = (answer: HostAnswer) => new HostRepoWriter({ outboxRoot: outbox, repoRoot: repo, call: async () => answer });
  expect(await answering({ kind: 'answer', value: { invalid: true } }).apply(writes)).toEqual([{ kind: 'rejected' }, { kind: 'rejected' }]);
  for (const value of [{ results: [{ kind: 'ok' }] }, { results: [{ kind: 'ok' }, { kind: 'odd' }] }, 'x', undefined, null]) {
    expect(await answering({ kind: 'answer', value }).apply(writes)).toEqual([{ kind: 'failed' }, { kind: 'failed' }]);
  }
  expect(await answering({ kind: 'error' }).apply(writes)).toEqual([{ kind: 'failed' }, { kind: 'failed' }]);
  // Other kinds go through as they are, each op its own.
  expect(
    await answering({ kind: 'answer', value: { results: [{ kind: 'changed' }, { kind: 'no-session' }] } }).apply(writes),
  ).toEqual([{ kind: 'changed' }, { kind: 'no-session' }]);
  expect(await answering({ kind: 'answer', value: { results: [{ kind: 'rejected' }, { kind: 'failed' }] } }).apply(writes)).toEqual([
    { kind: 'rejected' },
    { kind: 'failed' },
  ]);
});

test('the ok writes of one call share one visible wait', async () => {
  const r = await rig({ visibleWaitMs: 120 });
  r.host.mode = 'never';
  const writes: RepoWrite[] = Array.from({ length: 8 }, (_, i) => ({ op: 'mkdir', repoRel: enc(`d${i}`) }));
  const started = performance.now();

  expect(await r.writer.apply(writes)).toEqual(writes.map(() => ({ kind: 'unconfirmed' })));

  // Eight waits of their own would take 960 ms.
  const took = performance.now() - started;
  expect(took).toBeGreaterThanOrEqual(110);
  expect(took).toBeLessThan(500);
});

test('more writes than MAX_REPO_OPS are sent in several calls', async () => {
  const r = await rig();
  const writes: RepoWrite[] = Array.from({ length: MAX_REPO_OPS + 44 }, (_, i) => ({ op: 'mkdir', repoRel: enc(`d${i}`) }));

  const results = await r.writer.apply(writes);

  expect(results).toHaveLength(MAX_REPO_OPS + 44);
  expect(results.every((x) => x.kind === 'ok')).toBe(true);
  expect(r.host.calls.map((c) => c.ops.length)).toEqual([MAX_REPO_OPS, 44]);
});

test('a failed outbox write removes the entries already written and throws', async () => {
  let opens = 0;
  const fs = {
    ...nodeFs,
    open: (async (...args: Parameters<typeof fsp.open>) => {
      if (args[1] === 'wx' && ++opens === 2) throw Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' });
      return fsp.open(...args);
    }) as typeof fsp.open,
  };
  const r = await rig({ fs });

  await expect(
    r.writer.apply([
      { op: 'put', repoRel: enc('a'), data: cipher('a'), expect: { kind: 'absent' } },
      { op: 'put', repoRel: enc('b'), data: cipher('b'), expect: { kind: 'absent' } },
    ]),
  ).rejects.toMatchObject({ code: 'ENOSPC' });
  expect(await readdir(r.outbox)).toEqual([]);
  expect(r.host.calls).toEqual([]);
});

test('removeTemps does nothing', async () => {
  const r = await rig();
  const temp = join(r.repo, `.sbtmp-${randomBytes(4).toString('hex')}`);
  await writeFile(temp, 'x');
  expect(await r.writer.removeTemps()).toBe(0);
  expect(existsSync(temp)).toBe(true);
});

test('abort answers no-session to a call in flight and to later calls without calling the host', async () => {
  const r = await rig();
  r.host.mode = 'hang';
  const writes: RepoWrite[] = [
    { op: 'put', repoRel: enc('a'), data: cipher('a'), expect: { kind: 'absent' } },
    { op: 'mkdir', repoRel: enc('d') },
  ];
  const inFlight = r.writer.apply(writes);
  while (r.host.calls.length === 0) await sleep(1);

  r.writer.abort();

  expect(await inFlight).toEqual([{ kind: 'no-session' }, { kind: 'no-session' }]);
  expect(await r.writer.apply(writes)).toEqual([{ kind: 'no-session' }, { kind: 'no-session' }]);
  expect(r.host.calls).toHaveLength(1);
  // The entry of the call in flight stays (the host may be applying it; its cleanup removes it). The later call wrote none.
  const [op] = r.host.calls[0].ops as Array<RepoOp & { entry: string }>;
  expect(await readdir(r.outbox)).toEqual([op.entry]);
});

test('abort during the wait for a write to show answers unconfirmed: the host has written it', async () => {
  const r = await rig({ visibleWaitMs: 5_000 });
  r.host.mode = 'never';
  const answers: RepoOpResult[] = [{ kind: 'ok' }, { kind: 'changed' }, { kind: 'ok', levels: 1 }];
  const call = r.host.call.bind(r.host);
  r.host.call = async (args) => (await call(args), { kind: 'answer', value: { results: answers } });
  const inFlight = r.writer.apply([
    { op: 'mkdir', repoRel: enc('d') },
    { op: 'mkdir', repoRel: enc('e') },
    { op: 'prune', repoRel: enc('f') },
  ]);
  while (r.host.calls.length === 0) await sleep(1);
  await sleep(10);
  const started = performance.now();

  r.writer.abort();

  expect(await inFlight).toEqual([{ kind: 'unconfirmed' }, { kind: 'changed' }, { kind: 'unconfirmed', levels: 1 }]);
  expect(performance.now() - started).toBeLessThan(1_000);
});

test('abort while entries are being written: no host call follows', async () => {
  let opened = 0;
  let reached!: () => void;
  const second = new Promise<void>((resolve) => (reached = resolve));
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  const r = await rig({
    fs: {
      ...nodeFs,
      open: (async (...args: Parameters<typeof nodeFs.open>) => {
        if (++opened === 2) {
          reached();
          await gate;
        }
        return nodeFs.open(...args);
      }) as typeof nodeFs.open,
    },
  });
  const puts = ['a', 'b', 'c', 'd'].map((name): RepoWrite => ({ op: 'put', repoRel: enc(name), data: cipher(name), expect: { kind: 'absent' } }));
  const staging = r.writer.apply(puts);
  await second;

  r.writer.abort();
  release();

  expect(await staging).toEqual(puts.map(() => ({ kind: 'no-session' })));
  expect(r.host.calls).toEqual([]);
  // No further entry was begun, and none is left for a host that was not asked.
  expect(opened).toBe(2);
  expect(await readdir(r.outbox)).toEqual([]);
});
