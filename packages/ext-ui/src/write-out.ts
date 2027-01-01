// A stop the user asked for (session-end design 5.2): with the session still open, what the clone does not have yet is
// written first. It ends by itself once nothing is left; after 3 s the user may end at once or go on editing.
import type { FlushResult } from '@sbuild/ext-protocol';
import { END_SAVE_TIMEOUT_MS, withTimeout } from './end-rules.js';

/** From the command on, the save included: most ends are over by then and say nothing. */
export const WRITE_OUT_QUIET_MS = 3_000;
/** From one question to the next, at least. */
export const WRITE_OUT_RETRY_MS = 1_000;
/** So many numbers in a row no lower than the lowest before them are `stuck`. */
export const WRITE_OUT_STUCK_ROUNDS = 3;

export type WriteOutChoice = 'now' | 'keep';
export type WriteOutEnd = 'done' | WriteOutChoice | 'superseded';
/** `left` is absent where the count is not known. */
export type WriteOutView = { kind: 'quiet' } | { kind: 'writing'; left?: number } | { kind: 'stuck'; left: number };

export interface WriteOutDeps {
  save(): Promise<void>;
  /** `WS.flush`. Without a time limit: a minimized window answers late, and the two choices are always there. */
  flush(): Promise<FlushResult | undefined>;
  /** For the status bar. */
  show(view: WriteOutView): void;
  notice(view: WriteOutView): PromiseLike<WriteOutChoice | undefined>;
  pick(view: WriteOutView): PromiseLike<WriteOutChoice | undefined>;
  log(line: string): void;
  /** `지금 끝내기` in a notice of this phase that stayed on the screen after `편집 계속`: a stop the user asks for now. */
  stopAgain(): void;
}

/** What the stop command does: `ask` is the phase below asking again, `end` a window whose sync has not started. */
export function stopAction(p: { ending: boolean; writing: boolean; ready: boolean }): 'none' | 'ask' | 'write-out' | 'end' {
  if (p.ending) return 'none';
  if (p.writing) return 'ask';
  return p.ready ? 'write-out' : 'end';
}

export class WriteOut {
  private settle!: (end: WriteOutEnd) => void;
  private readonly settled = new Promise<WriteOutEnd>((resolve) => (this.settle = resolve));
  private over = false;
  private kept = false;
  private quiet = true;
  private view: WriteOutView = { kind: 'writing' };
  private rounds = 0;
  /** The last answer's number. */
  private left: number | undefined;
  private lowest = Number.POSITIVE_INFINITY;
  private notLower = 0;
  private pause: ReturnType<typeof setTimeout> | undefined;

  constructor(private readonly deps: WriteOutDeps) {}

  /** Once. Resolves as soon as it is decided, also while an answer is out. */
  async run(): Promise<WriteOutEnd> {
    const from = performance.now();
    this.deps.show({ kind: 'quiet' });
    const noticed = setTimeout(() => {
      this.quiet = false;
      this.deps.show(this.view);
      this.say();
    }, WRITE_OUT_QUIET_MS);
    void this.work();
    const end = await this.settled;
    clearTimeout(noticed);
    clearTimeout(this.pause);
    this.deps.log(`write-out: ${end} rounds=${this.rounds} left=${this.left ?? '?'} ms=${Math.round(performance.now() - from)}`);
    return end;
  }

  /** The two choices once more: the notice may have been closed. */
  askAgain(): Promise<void> {
    return this.choice(this.deps.pick(this.view));
  }

  /** The session ends for another reason. */
  supersede(): void {
    this.finish('superseded');
  }

  private finish(end: WriteOutEnd): void {
    if (this.over) {
      if (this.kept && end === 'now') this.deps.stopAgain();
      return;
    }
    this.over = true;
    this.kept = end === 'keep';
    this.settle(end);
  }

  private async work(): Promise<void> {
    await withTimeout(this.deps.save(), END_SAVE_TIMEOUT_MS).catch(() => undefined);
    while (!this.over) {
      const asked = performance.now();
      this.rounds++;
      const answer = await this.deps.flush().catch(() => undefined);
      if (this.over) return;
      this.left = answer?.left;
      if (this.left === 0) return this.finish('done');
      this.counted(this.left);
      const pause = asked + WRITE_OUT_RETRY_MS - performance.now();
      if (pause > 0) await new Promise<void>((resolve) => (this.pause = setTimeout(resolve, pause)));
    }
  }

  private counted(left: number | undefined): void {
    const was = this.view.kind;
    if (left === undefined) {
      // Nothing was learned: what was stuck still is.
      if (was !== 'stuck') this.view = { kind: 'writing' };
    } else {
      this.notLower = left < this.lowest ? 0 : this.notLower + 1;
      this.lowest = Math.min(this.lowest, left);
      this.view = { kind: this.notLower >= WRITE_OUT_STUCK_ROUNDS ? 'stuck' : 'writing', left };
    }
    if (this.quiet) return;
    this.deps.show(this.view);
    if (this.view.kind === 'stuck' && was !== 'stuck') this.say();
  }

  private say(): void {
    void this.choice(this.deps.notice(this.view));
  }

  private async choice(asked: PromiseLike<WriteOutChoice | undefined>): Promise<void> {
    try {
      const choice = await asked;
      if (choice !== undefined) this.finish(choice);
    } catch {
      // The phase goes on; the status bar asks again.
    }
  }
}
