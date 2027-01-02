import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { END_STEP, NO_HOST_STEP, type StopResult } from '@sbuild/ext-protocol';
import type { DraftInput, SavedFile, SavedOutcome, Unwritten, UnwrittenFile } from '@sbuild/sync';
import { type EndStepDeps, HeldDrafts, endStep } from '../src/end-step.js';

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

const never = <T>() => new Promise<T>(() => {});
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
/** One that changed later has the higher number. */
const file = (plainRel: string, mtimeMs = 0, more: Partial<UnwrittenFile> = {}): UnwrittenFile => ({ plainRel, mtimeMs, ...more });
const counted = (files: UnwrittenFile[] = [], deleted: string[] = [], complete = true): Unwritten => ({ files, deleted, complete });
type Seal = { missed: number; complete: boolean };

/** Everything answers at once and there is nothing to write; `over` replaces parts. `log`: what began, with its time. */
function setup(over: {
  host?: boolean;
  editors?: DraftInput[];
  drafts?: false;
  held?: HeldDrafts;
  flush?: (o: { timeoutMs: number; last?: true }) => Promise<Unwritten>;
  dispose?: () => Promise<void>;
  unwritten?: (o: { timeoutMs: number }) => Promise<Unwritten>;
  seal?: (o: { timeoutMs: number }) => Promise<Seal>;
  write?: (d: DraftInput) => Promise<{ saved: number; failed: number }>;
  writeSaved?: (f: SavedFile) => Promise<SavedOutcome>;
} = {}) {
  const log: string[] = [];
  const at = new Map<string, number>();
  const began = performance.now();
  const note = (what: string) => {
    log.push(what);
    if (!at.has(what)) at.set(what, Math.round(performance.now() - began));
  };
  const engine = {
    interruptLong: vi.fn(() => note('interrupt')),
    flushWorkspace: vi.fn((o: { timeoutMs: number; last?: true }) => (note('flush'), over.flush?.(o) ?? Promise.resolve(counted()))),
    dispose: vi.fn(() => (note('dispose'), over.dispose?.() ?? Promise.resolve())),
    unwritten: vi.fn((o: { timeoutMs: number }) => (note('count'), over.unwritten?.(o) ?? Promise.resolve(counted()))),
    sealIgnored: vi.fn((o: { timeoutMs: number }) => (note('vault'), over.seal?.(o) ?? Promise.resolve({ missed: 0, complete: true }))),
  };
  const sealed: SavedFile[] = [];
  const drafts = {
    write: vi.fn(async (inputs: readonly DraftInput[]) => {
      note(`editor ${inputs[0].plainRel}`);
      return over.write?.(inputs[0]) ?? { saved: 1, failed: 0 };
    }),
    writeSaved: vi.fn(async (files: readonly SavedFile[], o: { signal: AbortSignal; done(plainRel: string, outcome: SavedOutcome): void }) => {
      for (const f of files) {
        if (o.signal.aborted) return;
        note(`file ${f.plainRel}`);
        sealed.push(f);
        o.done(f.plainRel, (await over.writeSaved?.(f)) ?? 'written');
      }
    }),
    remove: vi.fn(async (names: readonly string[]) => note(`remove ${names.join()}`)),
  };
  const deps: EndStepDeps = {
    engine,
    host: over.host ?? true,
    editors: () => over.editors ?? [],
    ...(over.drafts === false ? {} : { drafts }),
    held: over.held ?? new HeldDrafts(),
    disposeKeys: () => note('keys'),
  };
  return { deps, engine, drafts, log, at, sealed };
}

/** Runs the step to its end on fake time, and says when that was. */
async function run(deps: EndStepDeps): Promise<{ result: StopResult; tookMs: number }> {
  const began = performance.now();
  let result: StopResult | undefined;
  void endStep(deps).then((r) => (result = r));
  for (let i = 0; result === undefined && i < 20_000; i++) await vi.advanceTimersByTimeAsync(1);
  return { result: result!, tookMs: performance.now() - began };
}

test('order: editors, interrupt, flush, dispose, vault and files, keys', async () => {
  const s = setup({
    editors: [{ plainRel: 'e.txt', text: 'typed' }],
    unwritten: async () => counted([file('a.txt')]),
  });
  const { result } = await run(s.deps);
  expect(s.log.slice(0, 4)).toEqual(['editor e.txt', 'interrupt', 'flush', 'dispose']);
  expect(s.log.slice(4, -1).sort()).toEqual(['count', 'file a.txt', 'vault']);
  expect(s.log.at(-1)).toBe('keys');
  expect(s.engine.flushWorkspace).toHaveBeenCalledWith({ timeoutMs: END_STEP.flushMs, last: true });
  expect(result).toEqual({ editors: { saved: 1, failed: 0 }, files: { kept: 1, lost: 0 } });
});

test('editors that use all 5 s leave 1 s for the flush, and those that got no turn failed', async () => {
  const s = setup({
    editors: ['a', 'b', 'c'].map((name) => ({ plainRel: name, text: 'typed' })),
    write: async () => (await sleep(3_000), { saved: 1, failed: 0 }),
    flush: async () => (await sleep(1_000), counted()),
  });
  const { result } = await run(s.deps);
  expect(s.at.get('flush')).toBe(END_STEP.editorsMs);
  expect(s.engine.flushWorkspace.mock.calls[0][0].timeoutMs).toBe(END_STEP.flushMs - END_STEP.editorsMs);
  // The second one was under way at 5 s and done at 6 s. The third did not begin then.
  expect(result.editors).toEqual({ saved: 2, failed: 1 });
  expect(s.drafts.write).toHaveBeenCalledTimes(2);
});

test('an editor that is sealed after its 5 s, but before the answer, counts', async () => {
  const s = setup({
    editors: [{ plainRel: 'slow', text: 'typed' }],
    write: async () => (await sleep(6_000), { saved: 1, failed: 0 }),
    flush: async () => (await sleep(2_000), counted()),
  });
  expect((await run(s.deps)).result.editors).toEqual({ saved: 1, failed: 0 });
});

test('the files begin once the flush has ended, not at its limit', async () => {
  const s = setup({ flush: async () => (await sleep(200), counted()), unwritten: async () => counted([file('a.txt')]) });
  const { tookMs } = await run(s.deps);
  expect(s.at.get('file a.txt')).toBe(200);
  expect(tookMs).toBeLessThan(300);
});

test('once the keys are gone no further file begins', async () => {
  const s = setup({
    unwritten: async () => counted(Array.from({ length: 20 }, (_, i) => file(`${i}.txt`))),
    writeSaved: async () => (await sleep(13_000), 'written'),
  });
  const { result } = await run(s.deps);
  expect(result.files).toEqual({ kept: 0, lost: 20 });
  await vi.advanceTimersByTimeAsync(5_000);
  expect(s.drafts.writeSaved).toHaveBeenCalledTimes(8);
});

test('a file that was being written when the keys went counts once its record is there', async () => {
  const s = setup({
    unwritten: async () => counted(Array.from({ length: 16 }, (_, i) => file(`${i}.txt`))),
    // Two rounds of eight: the second one ends 200 ms after the keys have gone.
    writeSaved: async () => (await sleep(END_STEP.filesMs / 2 + 100), 'written'),
  });
  const { result, tookMs } = await run(s.deps);
  expect(s.at.get('keys')).toBe(END_STEP.filesMs);
  expect(result.files).toEqual({ kept: 16, lost: 0 });
  expect(Math.round(tookMs)).toBe(END_STEP.filesMs + 200);
});

test('a step that begins late has that much less time for everything', async () => {
  const s = setup({
    editors: ['a', 'b'].map((name) => ({ plainRel: name, text: 'typed' })),
    write: () => never(),
    flush: () => never(),
    unwritten: async () => counted([file('a.txt')]),
    writeSaved: () => never(),
  });
  const { tookMs } = await run({ ...s.deps, elapsedMs: 2_500 });
  expect(s.at.get('flush')).toBe(END_STEP.editorsMs - 2_500);
  expect(s.engine.flushWorkspace.mock.calls[0][0].timeoutMs).toBe(END_STEP.flushMs - END_STEP.editorsMs);
  expect(s.at.get('dispose')).toBe(END_STEP.flushMs - 2_500);
  expect(s.at.get('keys')).toBe(END_STEP.filesMs - 2_500);
  expect(Math.round(tookMs)).toBe(END_STEP.filesMs - 2_500 + 500);
});

test('without the host: no flush, the first saved file starts within 1 s, and the keys go by the shorter limit', async () => {
  const s = setup({ host: false, flush: () => never(), unwritten: async () => counted([file('a.txt'), file('b.txt')]), writeSaved: (f) => (f.plainRel === 'a.txt' ? never() : Promise.resolve('written')) });
  const { result, tookMs } = await run(s.deps);
  expect(s.engine.flushWorkspace).not.toHaveBeenCalled();
  expect(s.at.get('file a.txt')).toBeLessThan(1_000);
  expect(s.at.get('keys')).toBeLessThanOrEqual(NO_HOST_STEP.filesMs + 5);
  // The editor gives a closing window 4.9 s (spike S4).
  expect(tookMs).toBeLessThanOrEqual(4_500);
  expect(s.log.at(-1)).toBe('keys');
  expect(result.files).toEqual({ kept: 1, lost: 1 });
});

test('without the host the editors have 1.5 s', async () => {
  const s = setup({ host: false, editors: [{ plainRel: 'e', text: 'typed' }], write: () => never() });
  await run(s.deps);
  expect(s.at.get('dispose')).toBe(NO_HOST_STEP.editorsMs);
});

test.each([
  // The count after a stopped flush still ends.
  ['a flush', { flush: () => never<Unwritten>() }, { kept: 2, lost: 0 }, END_STEP.flushMs],
  ['a dispose', { dispose: () => never<void>() }, { kept: 0 }, END_STEP.filesMs],
  ['a count', { unwritten: () => never<Unwritten>() }, { kept: 0 }, END_STEP.filesMs],
  ['a vault pass', { seal: () => never<Seal>() }, { kept: 2 }, END_STEP.filesMs],
  // The answer waits half a second for it, the keys do not.
  ['a draft write', { writeSaved: (f: SavedFile) => (f.plainRel === 'a.txt' ? never<SavedOutcome>() : Promise.resolve('written' as const)) }, { kept: 1, lost: 1 }, END_STEP.filesMs + 500],
])('%s that never returns: the keys go by 12 s, and the answer says what is known', async (_what, over, files, endedAt) => {
  const s = setup({ unwritten: async () => counted([file('a.txt'), file('b.txt')]), ...over });
  const { result, tookMs } = await run(s.deps);
  expect(result.files).toEqual(files);
  expect(s.at.get('keys')).toBeLessThanOrEqual(Math.min(endedAt, END_STEP.filesMs) + 5);
  expect(tookMs).toBeLessThanOrEqual(endedAt + 5);
  expect(s.engine.dispose).toHaveBeenCalledTimes(1);
  expect(s.log.indexOf('dispose')).toBeLessThan(s.log.indexOf('keys'));
});

test('parts that throw do not keep the keys, and what they did not say is not known', async () => {
  const fail = () => Promise.reject(new Error('no'));
  const s = setup({ editors: [{ plainRel: 'e', text: 'typed' }], write: fail, flush: fail, dispose: fail });
  s.engine.interruptLong.mockImplementation(() => {
    throw new Error('no');
  });
  const { result } = await run(s.deps);
  expect(s.engine.flushWorkspace).toHaveBeenCalledTimes(1);
  expect(s.log.at(-1)).toBe('keys');
  expect(result).toEqual({ editors: { saved: 0, failed: 1 }, files: { kept: 0 } });
});

test('newest first until 12 s', async () => {
  const files = Array.from({ length: 100 }, (_, i) => file(`f${i}`, i));
  // Eight at once: eleven rounds of a second end in time.
  const s = setup({ unwritten: async () => counted(files), writeSaved: async () => (await sleep(1_050), 'written') });
  const { result } = await run(s.deps);
  expect(result.files).toEqual({ kept: 88, lost: 12 });
  expect(s.sealed.slice(0, 8).map((f) => f.plainRel)).toEqual(['f99', 'f98', 'f97', 'f96', 'f95', 'f94', 'f93', 'f92']);
  expect(s.sealed.map((f) => f.plainRel)).toEqual(files.map((f) => f.plainRel).reverse().slice(0, s.sealed.length));
});

test('a newer file found later goes before the older ones that still wait', async () => {
  const old = Array.from({ length: 50 }, (_, i) => file(`old${i}`, i));
  let calls = 0;
  const s = setup({
    unwritten: async ({ timeoutMs }) => {
      await sleep(timeoutMs);
      return ++calls === 1 ? counted(old, [], false) : counted([...old, file('new', 1_000)]);
    },
    writeSaved: async () => (await sleep(1_500), 'written'),
  });
  await run(s.deps);
  // Eight were under way when it was found.
  expect(s.sealed.map((f) => f.plainRel).indexOf('new')).toBe(8);
});

test('a file found in two partial counts is sealed once', async () => {
  let calls = 0;
  const s = setup({ unwritten: async ({ timeoutMs }) => (await sleep(timeoutMs), counted([file('a.txt')], [], ++calls === 3)) });
  const { result } = await run(s.deps);
  expect(s.sealed.map((f) => f.plainRel)).toEqual(['a.txt']);
  expect(result.files).toEqual({ kept: 1, lost: 0 });
});

test('a count that does not finish leaves lost absent, and what it finds is written meanwhile', async () => {
  const s = setup({ unwritten: async ({ timeoutMs }) => (await sleep(timeoutMs), counted([file('a.txt')], ['gone.txt'], false)) });
  const { result } = await run(s.deps);
  expect(result.files).toEqual({ kept: 1 });
  expect(s.at.get('file a.txt')).toBeLessThanOrEqual(1_005);
});

test('a part that gives up at once is asked again, not without a pause', async () => {
  // Rules that cannot be read: the count ends at once and knows nothing.
  const s = setup({ unwritten: async () => counted([], [], false), seal: async () => ({ missed: 0, complete: false }) });
  const { result } = await run(s.deps);
  expect(result.files).toEqual({ kept: 0 });
  expect(s.engine.unwritten.mock.calls.length).toBeGreaterThan(10);
  expect(s.engine.unwritten.mock.calls.length).toBeLessThan(200);
});

test('a vault pass that does not finish leaves lost absent, and one that is complete later counts', async () => {
  const not = setup({ seal: async ({ timeoutMs }) => (await sleep(timeoutMs), { missed: 0, complete: false }) });
  expect((await run(not.deps)).result.files).toEqual({ kept: 0 });

  let calls = 0;
  const later = setup({ seal: async ({ timeoutMs }) => (await sleep(timeoutMs), { missed: 2, complete: ++calls === 3 }) });
  expect((await run(later.deps)).result.files).toEqual({ kept: 0, lost: 2 });
});

test('lost: deleted files, files that failed, and what the vault missed', async () => {
  const s = setup({
    unwritten: async () => counted([file('a.txt'), file('big.bin')], ['gone.txt', 'gone2.txt']),
    writeSaved: async (f) => (f.plainRel === 'big.bin' ? 'failed' : 'written'),
    seal: async () => ({ missed: 3, complete: true }),
  });
  expect((await run(s.deps)).result.files).toEqual({ kept: 1, lost: 6 });
});

test('a saved file goes with its base, what was on its way, and the hash of its held record', async () => {
  const held = new HeldDrafts([{ names: ['r1', 'r2'], plainRel: 'a.txt', plainHash: 'h1' }, { names: ['r3'], plainRel: 'b.txt', plainHash: 'h3' }]);
  const s = setup({
    held,
    unwritten: async () => counted([file('a.txt', 2, { baseHash: 'b0', sent: ['s1'] }), file('b.txt', 1), file('c.txt', 0)]),
    writeSaved: async (f) => (f.plainRel === 'b.txt' ? 'held' : 'written'),
  });
  const { result } = await run(s.deps);
  expect(s.sealed).toMatchObject([{ plainRel: 'a.txt', baseHash: 'b0', sent: ['s1'], heldHash: 'h1' }, { plainRel: 'b.txt', heldHash: 'h3' }, { plainRel: 'c.txt' }]);
  expect(s.sealed[2].heldHash).toBeUndefined();
  expect(result.files).toEqual({ kept: 3, lost: 0 });
  // The newer record replaces the one that was held; the one that says the same stays.
  expect(s.drafts.remove.mock.calls).toEqual([[['r1', 'r2']]]);
  expect(held.all().map((d) => d.plainRel)).toEqual(['b.txt']);
});

test('a held record stays when the newer one could not be written', async () => {
  const held = new HeldDrafts([{ names: ['r1'], plainRel: 'a.txt', plainHash: 'h1' }]);
  const s = setup({ held, unwritten: async () => counted([file('a.txt')]), writeSaved: async () => 'failed' });
  await run(s.deps);
  expect(s.drafts.remove).not.toHaveBeenCalled();
  expect(held.get('a.txt')).toBeDefined();
});

test('before the start has completed no saved file becomes a draft, and the number is not known', async () => {
  const s = setup({ drafts: false, editors: [{ plainRel: 'e', text: 'typed' }], unwritten: async () => counted([file('a.txt')]) });
  const { result } = await run(s.deps);
  expect(result).toEqual({ editors: { saved: 0, failed: 1 }, files: { kept: 0 } });
  // The ignored files are kept as before.
  expect(s.log).toContain('vault');
});
