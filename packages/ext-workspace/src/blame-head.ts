/*
 * When the blame of a workspace file is walked again (M9 design 5.6). Its lines belong to the versions below HEAD, so
 * they are out of date once HEAD is another commit: after a commit, or after a git state that came with one. A state
 * does not say where HEAD is, and it also comes for every saved file, so the refs are asked once the states are quiet.
 * No editor API here; history-view.ts asks the refs and walks.
 */
import type { BlameResult, BlameTarget } from './blame-run.js';
import type { HistoryError } from './history-model.js';

/** HEAD is asked this long after the last sign that it may have moved. */
export const HEAD_QUIET_MS = 1_000;
/** While signs keep coming, HEAD is asked this long after the first. */
export const HEAD_MAX_WAIT_MS = 5_000;

/**
 * Whether a blame is to be walked again: it shows another commit than HEAD (undefined: no commit yet, the target's
 * `''`), or a walk that the host failed (the first one, or one for older history, which had no other lines to keep).
 * A history version does not follow HEAD.
 */
export function isBehindHead(
  blame: { readonly workspace: boolean; readonly target: BlameTarget; readonly result?: Pick<BlameResult, 'hostFailed'> | undefined },
  head: string | undefined,
): boolean {
  return blame.workspace && (blame.target.commit !== (head ?? '') || blame.result?.hostFailed === true);
}

/**
 * Whether what a walk to another HEAD answered takes the place of the lines shown. Not after a failure of the host,
 * before the walk or during it: the lines and their commit stay, so the blame is still behind HEAD and the next sign
 * walks again.
 */
export function replacesLines(answer: BlameResult | HistoryError): boolean {
  return !('error' in answer) && !answer.hostFailed;
}

/**
 * Walks the blames `behind` HEAD one after another: the host runs one git call at a time and lets a few wait, so many
 * walks side by side would have its other callers refused. Whose turn is next is seen when it comes, a `visible` one
 * first. A walk that waits for keys calls `pass`: its turn is over, and once the keys are there it goes on beside the
 * others.
 */
export async function walkInTurn<T>(
  behind: Iterable<T>,
  visible: (one: T) => boolean,
  walk: (one: T, pass: () => void) => Promise<void>,
): Promise<void> {
  const left = [...behind];
  while (left.length > 0) {
    const [next] = left.splice(Math.max(0, left.findIndex(visible)), 1);
    await new Promise<void>((resolve) => walk(next, resolve).then(resolve, resolve));
  }
}

export interface HeadCheckDeps {
  /** Whether a blame of a workspace file is open: nothing is asked without one. */
  open(): boolean;
  /** Asks where HEAD is and walks the blames behind it; settles once none of them has its turn any more. */
  check(): Promise<void>;
}

/** Asks where HEAD is, one question with its walks at a time, after `moved` calls. */
export class HeadCheck {
  #timer: ReturnType<typeof setTimeout> | undefined;
  /** The first `moved` since the last question. */
  #since: number | undefined;
  /** The question on its way, or its walks; another object after `clear`. */
  #running: object | undefined;
  /** `moved` was called during them. */
  #again = false;

  constructor(private readonly deps: HeadCheckDeps) {}

  /** HEAD may have moved. */
  moved(): void {
    if (!this.deps.open()) return;
    if (this.#running !== undefined) {
      this.#again = true;
      return;
    }
    const now = Date.now();
    this.#since ??= now;
    clearTimeout(this.#timer);
    this.#timer = setTimeout(() => void this.#ask(), Math.max(0, Math.min(HEAD_QUIET_MS, this.#since + HEAD_MAX_WAIT_MS - now)));
  }

  /** At the end of a session: drops the wait, and what comes of a question on its way. */
  clear(): void {
    clearTimeout(this.#timer);
    this.#timer = undefined;
    this.#since = undefined;
    this.#running = undefined;
    this.#again = false;
  }

  async #ask(): Promise<void> {
    this.#timer = undefined;
    this.#since = undefined;
    if (!this.deps.open()) return;
    const running = {};
    this.#running = running;
    try {
      await this.deps.check();
    } catch {
      // The next sign asks again.
    }
    if (this.#running !== running) return;
    this.#running = undefined;
    if (!this.#again) return;
    this.#again = false;
    this.moved();
  }
}
