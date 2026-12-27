// Decisions of an editing start (local-window.ts). No vscode, so the tests can load it.

/** `show` until the start is canceled: a step that ends badly after that shows no notice of its own. */
export function unlessCanceled<A extends unknown[]>(signal: AbortSignal, show: (...args: A) => void): (...args: A) => void {
  return (...args) => {
    if (!signal.aborted) show(...args);
  };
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
