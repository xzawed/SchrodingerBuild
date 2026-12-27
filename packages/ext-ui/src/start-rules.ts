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

/** A start or an import asked for while one runs. */
export const START_IN_PROGRESS_TEXT =
  '편집 시작이나 가져오기가 이미 진행 중입니다. 떠 있는 입력 창, 확인 창이나 진행 알림에서 이어 가거나 취소하세요. 방금 취소했다면 하던 일이 끝난 뒤 다시 시작하세요.';

/** The cancel button of a progress notice as the signal the docker calls take. It works as long as the notice is up. */
export function cancelSignal(token: { isCancellationRequested: boolean; onCancellationRequested(listener: () => void): unknown }): AbortSignal {
  const aborter = new AbortController();
  if (token.isCancellationRequested) aborter.abort();
  else token.onCancellationRequested(() => aborter.abort());
  return aborter.signal;
}
