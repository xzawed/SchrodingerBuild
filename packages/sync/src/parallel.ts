/** Files read at once. Node's four I/O threads are the limit in practice: 8, 32 and 128 took the same time (M17 2.2). */
export const READS_AT_ONCE = 32;
/** Ciphertext held at once while files are read side by side. */
export const READ_BYTES_AT_ONCE = 64 * 1024 * 1024;

/**
 * `fn` for each item, started in order, at most `limit` at a time. After a failure no further item is started, and the
 * first error is thrown once those under way are over: nothing goes on behind the caller's back.
 */
export async function eachOf<T>(items: readonly T[], limit: number, fn: (item: T, index: number) => Promise<void>): Promise<void> {
  let at = 0;
  let failure: { err: unknown } | undefined;
  const worker = async (): Promise<void> => {
    while (at < items.length && failure === undefined) {
      const index = at++;
      try {
        await fn(items[index], index);
      } catch (err) {
        failure ??= { err };
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  if (failure !== undefined) throw failure.err;
}

/** Bytes held at once. One that is larger than the limit waits until nothing else is held, and is held alone. */
export class ByteBudget {
  private held = 0;
  private readonly waiting: Array<{ bytes: number; go: () => void }> = [];

  constructor(private readonly limit: number) {}

  async take(bytes: number): Promise<void> {
    if (this.waiting.length > 0 || !this.fits(bytes)) await new Promise<void>((go) => this.waiting.push({ bytes, go }));
    else this.held += bytes;
  }

  give(bytes: number): void {
    this.held -= bytes;
    while (this.waiting.length > 0 && this.fits(this.waiting[0].bytes)) {
      const next = this.waiting.shift()!;
      this.held += next.bytes;
      next.go();
    }
  }

  private fits(bytes: number): boolean {
    return this.held === 0 || this.held + bytes <= this.limit;
  }
}
