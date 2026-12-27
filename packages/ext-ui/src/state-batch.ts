/** The part of `vscode.Memento` this needs; tests pass a fake. */
export interface StateWriter {
  update(key: string, value: unknown): Thenable<void>;
}

/**
 * Writes the entries as one change: every `update` is asked before any is awaited, and the extension host sends the
 * updates of one turn as one copy of the whole state.
 *
 * An extension's global state is one object. The editor echoes every stored copy back to the extension host, which
 * replaces its object with it. When a second write follows the first by about 100–200 ms, the echo of the first lands
 * after the second and, until the echo of the second, the state reads as it was after the first: a dropped session
 * record is back (M4 e2e, VS Code 1.149.0). Any write in that time stores that old object (race probe on VS Code
 * 1.144.0 and 1.149.0; not seen on Cursor 3.31.15). One change has no such gap; what follows it must not write before
 * its own echo (see `onRecordDropped`).
 */
export async function updateTogether(state: StateWriter, entries: ReadonlyArray<readonly [key: string, value: unknown]>): Promise<void> {
  await Promise.all(entries.map(([key, value]) => state.update(key, value)));
}

/**
 * Clears `key`, or no write when nothing is stored there (`stored` is its value now). A write that changes nothing still
 * sends the whole object and has an echo, which a later write can race.
 */
export function clearWrites(key: string, stored: unknown): Array<readonly [string, unknown]> {
  return stored === undefined ? [] : [[key, undefined]];
}

/**
 * How long after a write its late echo can still arrive: about 220 ms usually, past 700 ms in one run on VS Code
 * 1.144.0 (race probe above). The dev harness waits as long for a quiet state (`STATE_SETTLE`, dev-settle.ts).
 */
export const STATE_ECHO_MS = 700;

/** Milliseconds until a write made now falls outside the echo of the window's last write, made at `lastWriteAt`. */
export function quietDelayMs(now: number, lastWriteAt: number, quietMs = STATE_ECHO_MS): number {
  return Math.max(0, lastWriteAt + quietMs - now);
}

/**
 * One window's global state writes. A write that something waits for goes at once (`write`); a record that can wait goes
 * after the echo of the window's last write (`writeLater`), so it is never the third write within an echo, which would
 * store the state from before the second.
 */
export class WindowState {
  private lastWriteAt = -Infinity;

  constructor(
    private readonly state: StateWriter,
    private readonly clock: { now: () => number; sleep: (ms: number) => Promise<unknown> } = {
      now: () => performance.now(),
      sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    },
  ) {}

  /** One change (`updateTogether`). No entries is no write. */
  async write(entries: ReadonlyArray<readonly [key: string, value: unknown]>): Promise<void> {
    if (entries.length === 0) return;
    this.lastWriteAt = this.clock.now();
    try {
      await updateTogether(this.state, entries);
    } finally {
      this.lastWriteAt = this.clock.now();
    }
  }

  /** `write` once the last write is past its echo. Not at all when `dropped` says so by then. */
  async writeLater(entries: ReadonlyArray<readonly [key: string, value: unknown]>, dropped: () => boolean = () => false): Promise<void> {
    for (let wait = this.wait(); wait > 0; wait = this.wait()) await this.clock.sleep(wait);
    if (!dropped()) await this.write(entries);
  }

  private wait(): number {
    return quietDelayMs(this.clock.now(), this.lastWriteAt);
  }
}
