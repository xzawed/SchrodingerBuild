import { activeKey, detachedKey, installAttemptsKey, type ActiveRecord } from './state-keys.js';

/**
 * Global state writes around the workspace extension install count. Each flow writes its keys as one change
 * (`updateTogether`): written in parts, the late echo of an earlier part makes the state read as before the later part,
 * and a write in that gap stores the old object (state-batch.ts, follow-up e2e "후속").
 */
type Writes = Array<readonly [string, unknown]>;

/** Window reloads to install the workspace extension before the container window gives up and goes back. */
export const MAX_INSTALL_ATTEMPTS = 2;

/** The stored count; anything that is not a whole count reads as none. */
export function storedInstallAttempts(value: unknown): number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : 0;
}

/**
 * The start flow's one write before it switches the window: the session record and, cleared, the install attempts and
 * the close time of the clone's container name (the name is the clone's, so an earlier session's would carry over).
 * The start removed the clone's containers before, and a close before the new container started tells the leftover
 * check nothing (`leftoverVerdict`). With both cleared, the new container window has nothing to clear at activation, so
 * an install count it writes next follows no write of its own whose late echo could undo it.
 */
export function startStateWrites(name: string, record: ActiveRecord): Writes {
  return [
    [activeKey(name), record],
    [installAttemptsKey(name), undefined],
    [detachedKey(name), undefined],
  ];
}
