// One local flow at a time, and notification buttons that hold nothing. No vscode, so the tests can load it.

/** Runs one flow at a time. A call while one runs only calls `refused`, where the caller tells the user. */
export class OneAtATime {
  #busy = false;

  get busy(): boolean {
    return this.#busy;
  }

  async run(flow: () => Promise<void>, refused?: () => void): Promise<void> {
    if (this.#busy) {
      refused?.();
      return;
    }
    this.#busy = true;
    try {
      await flow();
    } finally {
      this.#busy = false;
    }
  }
}

/**
 * Acts on a non-modal notification's button without waiting for the answer. Such a notification can stay
 * open for minutes; a flow that awaited it would hold its `OneAtATime` and refuse every start meanwhile.
 */
export function onChoice(answer: PromiseLike<string | undefined>, label: string, then: () => unknown): void {
  Promise.resolve(answer)
    .then((choice) => (choice === label ? then() : undefined))
    .catch(() => {});
}
