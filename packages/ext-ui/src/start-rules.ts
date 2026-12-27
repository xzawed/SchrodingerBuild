// Decisions of an editing start (local-window.ts). No vscode, so the tests can load it.

/**
 * Whether a start whose `docker run` failed removes the container by its name. Only without an exit code (-1: the
 * client was stopped at its limit, or did not start), when Docker may have made the container all the same. With a
 * code Docker itself removes what it made (`--rm`), and 125 also means that the name is taken: another window may be
 * editing in that container.
 */
export function removesAfterFailedRun(code: number): boolean {
  return code === -1;
}
