/** A long piece of work that stops at places of its own choice until it is told to go on. */
export class InTurns {
  private go: (() => void) | undefined;
  private over!: (ended: boolean) => void;
  private failed!: (err: unknown) => void;

  constructor(private readonly body: (turns: InTurns) => Promise<void>) {}

  /** Runs on to the next `pause` (false) or to the end (true). */
  next(): Promise<boolean> {
    return new Promise((resolve, reject) => {
      this.over = resolve;
      this.failed = reject;
      const go = this.go;
      this.go = undefined;
      if (go !== undefined) go();
      else this.body(this).then(() => this.over(true), (err) => this.failed(err));
    });
  }

  /** For the body: resolves at the next `next`. Work that is not taken up again just stays here. */
  pause(): Promise<void> {
    return new Promise((go) => {
      this.go = go;
      this.over(false);
    });
  }
}
