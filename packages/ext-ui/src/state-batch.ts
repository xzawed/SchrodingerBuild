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
