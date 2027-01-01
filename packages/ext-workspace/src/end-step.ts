import { END_STEP, NO_HOST_STEP, type StopResult } from '@sbuild/ext-protocol';
import type { ConsumedDraft, DraftInput, DraftStore, SyncEngine, Unwritten, UnwrittenFile } from '@sbuild/sync';

/*
 * The end of a session in the workspace (session-end design 5.3): what the clone does not get becomes a draft, and the
 * keys go whatever happens. No part is waited for past its time; one that is late goes on beside the next.
 */

/** Restored drafts whose content neither the clone nor the vault has yet, by the workspace file that holds it. */
export class HeldDrafts {
  private readonly byPath: Map<string, ConsumedDraft>;

  constructor(drafts: readonly ConsumedDraft[] = []) {
    this.byPath = new Map(drafts.map((draft) => [draft.plainRel, draft]));
  }

  all(): ConsumedDraft[] {
    return [...this.byPath.values()];
  }

  get(plainRel: string): ConsumedDraft | undefined {
    return this.byPath.get(plainRel);
  }

  delete(plainRel: string): void {
    this.byPath.delete(plainRel);
  }
}

export interface EndStepDeps {
  engine: Pick<SyncEngine, 'interruptLong' | 'flushWorkspace' | 'unwritten' | 'sealIgnored' | 'dispose'>;
  /** False when nothing can answer a host write (the ping lock, a closing window): no last sync, and `NO_HOST_STEP`. */
  host: boolean;
  /** Asked once, when the step begins. */
  editors(): readonly DraftInput[];
  /** Absent while the start has not completed: every file would look unwritten. Nothing becomes a draft then. */
  drafts?: Pick<DraftStore, 'write' | 'writeSaved' | 'remove'>;
  held: HeldDrafts;
  disposeKeys(): void;
  /** How long the UI extension has been waiting already; the step has that much less time. */
  elapsedMs?: number;
}

/** One slice of the count and of the vault pass: what was found is written meanwhile. */
const SLICE_MS = 1_000;
/** The least time between two slices. A count whose rules cannot be read ends at once. */
const SLICE_PAUSE_MS = 100;
/** How long the answer waits for the records that were being written when the keys went. They are sealed already. */
const LAST_WRITES_MS = 500;
/** Spike S4: more at once is no faster. */
const WRITES_AT_ONCE = 8;

export async function endStep(deps: EndStepDeps): Promise<StopResult> {
  const { engine, drafts } = deps;
  const { editorsMs, filesMs } = deps.host ? END_STEP : NO_HOST_STEP;
  const from = performance.now() - (deps.elapsedMs ?? 0);
  const left = (until: number): number => Math.max(0, from + until - performance.now());
  /** What `work` gives, or undefined if it fails or is not done at `until`. */
  const within = async <T>(until: number, work: () => T | Promise<T>): Promise<T | undefined> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<undefined>((resolve) => (timer = setTimeout(resolve, left(until), undefined)));
    try {
      return await Promise.race([(async () => work())(), late]);
    } catch {
      return undefined;
    } finally {
      clearTimeout(timer);
    }
  };

  let editors: readonly DraftInput[] = [];
  let sealedEditors = 0;
  let missed: number | undefined;
  const files = new SavedFiles(deps);
  try {
    await within(editorsMs, async () => {
      editors = deps.editors();
      for (const editor of editors) {
        if (drafts === undefined || left(editorsMs) === 0) return;
        // One call each, so that what is done counts also when a later one hangs.
        sealedEditors += (await drafts.write([editor])).saved;
      }
    });

    await within(0, () => engine.interruptLong());
    if (deps.host) await within(END_STEP.flushMs, () => engine.flushWorkspace({ timeoutMs: left(END_STEP.flushMs), last: true }));

    // Also where it does not return: it cuts off the host write that is under way.
    const disposed = await within(filesMs, async () => {
      await engine.dispose();
      return true;
    });
    if (disposed) {
      /** Calls `part` slice by slice until it is complete; undefined once the time is up. */
      const whole = async <T extends { complete: boolean }>(part: (timeoutMs: number) => Promise<T>, each?: (answer: T) => void): Promise<T | undefined> => {
        while (left(filesMs) > 0) {
          const began = performance.now();
          const answer = await part(Math.min(SLICE_MS, left(filesMs)));
          each?.(answer);
          if (answer.complete) return answer;
          const pause = began + SLICE_PAUSE_MS - performance.now();
          if (pause > 0) await new Promise((resolve) => setTimeout(resolve, pause));
        }
        return undefined;
      };
      await within(filesMs, () =>
        Promise.all([
          whole((timeoutMs) => engine.sealIgnored({ timeoutMs })).then((pass) => (missed = pass?.missed)),
          drafts === undefined
            ? undefined
            : whole((timeoutMs) => engine.unwritten({ timeoutMs }), (found) => files.add(found.files)).then((found) => files.counted(found)),
        ]),
      );
    }
  } finally {
    files.end();
    deps.disposeKeys();
  }
  // Such a record is there a moment later: without it the answer would call the file lost.
  await within(filesMs + LAST_WRITES_MS, () => files.written());
  const unkept = files.unkept();
  return {
    editors: { saved: sealedEditors, failed: editors.length - sealedEditors },
    files: { kept: files.kept.size, ...(unkept === undefined || missed === undefined ? {} : { lost: unkept + missed }) },
  };
}

/** The unwritten files on their way into the drafts folder: the one changed last goes first, whenever it was found. */
class SavedFiles {
  readonly kept = new Set<string>();
  private readonly seen = new Set<string>();
  /** The newest last. */
  private readonly waiting: UnwrittenFile[] = [];
  private readonly writing = new Set<Promise<void>>();
  private readonly stop = new AbortController();
  private all: Unwritten | undefined;

  constructor(private readonly deps: Pick<EndStepDeps, 'drafts' | 'held'>) {}

  add(files: readonly UnwrittenFile[]): void {
    for (const file of files) {
      if (this.seen.has(file.plainRel)) continue;
      this.seen.add(file.plainRel);
      this.waiting.push(file);
    }
    this.waiting.sort((a, b) => a.mtimeMs - b.mtimeMs);
    this.next();
  }

  /** The count is done, or not (undefined); resolves once nothing waits any more. */
  async counted(all: Unwritten | undefined): Promise<void> {
    this.all = all;
    await this.written();
  }

  async written(): Promise<void> {
    while (this.writing.size > 0) await Promise.race(this.writing);
  }

  /** No further file starts. */
  end(): void {
    this.stop.abort();
  }

  /** The files and deletes that are in no draft; undefined if they were not all counted. */
  unkept(): number | undefined {
    if (this.all === undefined) return undefined;
    return this.all.files.filter((file) => !this.kept.has(file.plainRel)).length + this.all.deleted.length;
  }

  private next(): void {
    while (this.writing.size < WRITES_AT_ONCE && !this.stop.signal.aborted) {
      const file = this.waiting.pop();
      if (file === undefined) return;
      const write = this.seal(file)
        .catch(() => undefined)
        .finally(() => {
          this.writing.delete(write);
          this.next();
        });
      this.writing.add(write);
    }
  }

  private async seal({ plainRel, baseHash, sent }: UnwrittenFile): Promise<void> {
    const { drafts, held } = this.deps;
    const old = held.get(plainRel);
    let written = false;
    await drafts?.writeSaved([{ plainRel, baseHash, sent, heldHash: old?.plainHash }], {
      signal: this.stop.signal,
      done: (_, outcome) => {
        if (outcome !== 'failed') this.kept.add(plainRel);
        written = outcome === 'written';
      },
    });
    if (!written || old === undefined) return;
    // Only now: the newer record takes the place of the held one.
    held.delete(plainRel);
    await drafts?.remove(old.names);
  }
}
