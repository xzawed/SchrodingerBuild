// The end of a session, told through the outbox as well (session-end design 5.4): the commands of a minimized window get
// through once in 30-60 s, and the workspace extension looks at this folder every second without the window.
import { randomBytes } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { isEndSignalName } from '@sbuild/ext-protocol';

/** For one `WS.start`. Kept in memory and sent with it only: nothing else in the container can raise the signal. */
export function newEndSignalName(): string {
  return `end-${randomBytes(16).toString('hex')}`;
}

/**
 * Makes an empty folder of that name in the outbox. A folder and not a file: `mkdir` follows no link the container may
 * have put there, and leaves whatever is there as it is, which is a signal too. Nothing waits for it.
 */
export function raiseEndSignal(p: {
  outboxPath: string;
  name: string;
  log(line: string): void;
  mkdir?(path: string): Promise<unknown>;
}): void {
  const make = async () => {
    if (!isEndSignalName(p.name)) throw new TypeError('not an end signal name');
    await (p.mkdir ?? ((path: string) => mkdir(path)))(join(p.outboxPath, p.name));
  };
  void make()
    .then(
      () => 'made',
      (err: unknown) => ((err as NodeJS.ErrnoException | null)?.code === 'EEXIST' ? 'there' : 'failed'),
    )
    .then((how) => p.log(`end: signal ${how}`));
}
