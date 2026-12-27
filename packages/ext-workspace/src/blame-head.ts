/*
 * When the blame of a workspace file is walked again (M9 design 5.6). Its lines belong to the versions below HEAD, so
 * they are out of date once HEAD is another commit: after a commit, or after a git state that came with one. A state
 * does not say where HEAD is, and it also comes for every saved file, so the refs are asked once the states are quiet.
 * No editor API here; history-view.ts asks the refs and walks.
 */
import type { BlameTarget } from './blame-run.js';

/** HEAD is asked this long after the last sign that it may have moved. */
export const HEAD_QUIET_MS = 1_000;
/** While signs keep coming, HEAD is asked this long after the first. */
export const HEAD_MAX_WAIT_MS = 5_000;

/** Whether a blame shows another commit than HEAD (undefined: no commit yet, the target's `''`). A history version does not follow HEAD. */
export function isBehindHead(blame: { readonly workspace: boolean; readonly target: BlameTarget }, head: string | undefined): boolean {
  return blame.workspace && blame.target.commit !== (head ?? '');
}

export interface HeadCheckDeps {
  /** Whether a blame of a workspace file is open: nothing is asked without one. */
  open(): boolean;
  /** Asks where HEAD is and walks the blames behind it. */
  check(): Promise<void>;
}

/** Asks where HEAD is, one question at a time, after `moved` calls. */
export class HeadCheck {
  #timer: ReturnType<typeof setTimeout> | undefined;
  /** The first `moved` since the last question. */
  #since: number | undefined;
  /** The question on its way; another object after `clear`. */
  #running: object | undefined;
  /** `moved` was called during the question. */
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
