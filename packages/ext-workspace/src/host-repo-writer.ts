import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { parseHeader } from '@sbuild/crypto';
import { MAX_REPO_OPS, parseRepoApplyResult, type RepoApplyArgs, type RepoOp } from '@sbuild/ext-protocol';
import { type RepoWrite, type RepoWriteResult, type RepoWriter, type SyncFs, nodeFs, readCipherNonce } from '@sbuild/sync';

/*
 * The engine's repo writes through the host (M7 design 5.2, 5.5). `/repo` is read-only in the container: each put's
 * ciphertext goes to `/outbox/<entry id>`, the UI extension checks it and applies the ops to the clone, and a write
 * counts as done only once `/repo` shows it. Only encrypted paths, entry ids and nonces go into the command.
 */

/** M4 `GIT_HOST_TIMEOUT_MS`: a call not answered by then may still be applied later (design 5.5). */
export const REPO_APPLY_TIMEOUT_MS = 30_000;
/** M7 spike S2: a host change showed in the container within 5.1 ms (p99); twice that, at least 250 ms. */
export const VISIBLE_WAIT_MS = 250;
export const VISIBLE_POLL_MS = 25;
/** The engine's batch limits for a full rescan and a rekey (M7 Task 5, spike S6). */
export const REPO_BATCH_OPS = 64;
export const REPO_BATCH_BYTES = 32 * 1024 * 1024;

export const NO_OUTBOX_MESSAGE = 'SchrodingerBuild: 이 컨테이너에는 보낼 곳 폴더(/outbox)가 없어 편집을 시작하지 않습니다.';

export type HostAnswer = { kind: 'answer'; value: unknown } | { kind: 'timeout' } | { kind: 'error' };

/** Runs a UI command: its answer, `timeout` without one in `timeoutMs`, `error` on a throw or a rejection. */
export function callHost(run: () => PromiseLike<unknown>, timeoutMs: number): Promise<HostAnswer> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve({ kind: 'timeout' }), timeoutMs);
    const done = (answer: HostAnswer) => {
      clearTimeout(timer);
      resolve(answer);
    };
    try {
      Promise.resolve(run()).then(
        (value) => done({ kind: 'answer', value }),
        () => done({ kind: 'error' }),
      );
    } catch {
      done({ kind: 'error' });
    }
  });
}

export interface HostRepoWriterDeps {
  outboxRoot: string;
  repoRoot: string;
  call(args: RepoApplyArgs): Promise<HostAnswer>;
  visibleWaitMs?: number;
  visiblePollMs?: number;
  fs?: SyncFs;
}

const NO_SESSION: RepoWriteResult = { kind: 'no-session' };
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const errorCode = (err: unknown): string | undefined => {
  const code = (err as { code?: unknown } | null)?.code;
  return typeof code === 'string' ? code : undefined;
};

export class HostRepoWriter implements RepoWriter {
  private readonly fs: SyncFs;
  private readonly visibleWaitMs: number;
  private readonly visiblePollMs: number;
  private aborted = false;
  /** Ends the wait for the call in flight: for its answer, or for its writes to show. */
  private interrupt: (() => void) | undefined;

  constructor(private readonly deps: HostRepoWriterDeps) {
    this.fs = deps.fs ?? nodeFs;
    this.visibleWaitMs = deps.visibleWaitMs ?? VISIBLE_WAIT_MS;
    this.visiblePollMs = deps.visiblePollMs ?? VISIBLE_POLL_MS;
  }

  async apply(writes: readonly RepoWrite[]): Promise<RepoWriteResult[]> {
    const results: RepoWriteResult[] = [];
    for (let i = 0; i < writes.length; i += MAX_REPO_OPS) {
      const chunk = writes.slice(i, i + MAX_REPO_OPS);
      results.push(...(this.aborted ? chunk.map(() => NO_SESSION) : await this.applyCall(chunk)));
    }
    return results;
  }

  /** The host cleans the clone's `.sbtmp-` files (design 5.8). */
  async removeTemps(): Promise<number> {
    return 0;
  }

  /**
   * The session is ending: the call in flight does not wait for the host any more. Without its answer it is `no-session`;
   * with it, what the host has written is `unconfirmed`. One still writing its outbox entries stops and removes them, and
   * every later one is `no-session`: neither calls the host. The entries of a call the host has stay: it may be applying
   * them, and its cleanup removes them once the container is gone.
   */
  abort(): void {
    this.aborted = true;
    this.interrupt?.();
  }

  private async applyCall(writes: readonly RepoWrite[]): Promise<RepoWriteResult[]> {
    const ops = await this.stage(writes);
    if (ops === undefined) return writes.map(() => NO_SESSION);
    const answer = await this.untilAborted(this.deps.call({ ops }).catch((): HostAnswer => ({ kind: 'error' })));
    if (answer === undefined) return writes.map(() => NO_SESSION);
    if (answer.kind === 'timeout') return writes.map(() => ({ kind: 'unanswered' }));
    if (answer.kind === 'error') return writes.map(() => ({ kind: 'failed' }));
    const parsed = parseRepoApplyResult(answer.value, ops.length);
    if (parsed === undefined) return writes.map(() => ({ kind: 'failed' }));
    if ('invalid' in parsed) return writes.map(() => ({ kind: 'rejected' }));
    const visible = await this.untilAborted(this.waitVisible(writes, parsed.results.map((r) => (r.kind === 'ok' ? r.levels ?? 0 : undefined))));
    return parsed.results.map((r, i): RepoWriteResult => {
      if (r.kind !== 'ok') return r;
      const kind = visible?.[i] ? 'ok' : 'unconfirmed';
      return r.levels === undefined ? { kind } : { kind, levels: r.levels };
    });
  }

  /**
   * Writes each put's ciphertext to its own new outbox entry. Removes those written again and throws on a failure, or
   * gives undefined once `abort` was called.
   */
  private async stage(writes: readonly RepoWrite[]): Promise<RepoOp[] | undefined> {
    const written: string[] = [];
    const unstage = async () => {
      for (const abs of written) await this.fs.unlink(abs).catch(() => undefined);
    };
    try {
      const ops: RepoOp[] = [];
      for (const w of writes) {
        if (this.aborted) break;
        switch (w.op) {
          case 'put': {
            const entry = randomBytes(16).toString('hex');
            const abs = join(this.deps.outboxRoot, entry);
            // The flush is the close: the outbox is a passage for the session and needs no durability (spike S6).
            const handle = await this.fs.open(abs, 'wx');
            written.push(abs);
            try {
              await handle.writeFile(w.data);
            } finally {
              await handle.close();
            }
            ops.push({ op: 'put', path: w.repoRel, entry, expect: w.expect });
            break;
          }
          case 'remove':
            ops.push({ op: 'remove', path: w.repoRel, expect: { kind: 'nonce', nonce: w.nonce } });
            break;
          case 'mkdir':
          case 'prune':
            ops.push({ op: w.op, path: w.repoRel });
            break;
        }
      }
      if (!this.aborted) return ops;
    } catch (err) {
      await unstage();
      throw err;
    }
    await unstage();
    return undefined;
  }

  /** The value, or undefined once `abort` came first. */
  private untilAborted<T>(work: Promise<T>): Promise<T | undefined> {
    if (this.aborted) return Promise.resolve(undefined);
    return new Promise<T | undefined>((resolve) => {
      this.interrupt = () => resolve(undefined);
      work.then(resolve, () => resolve(undefined));
    }).finally(() => {
      this.interrupt = undefined;
    });
  }

  /**
   * Whether `/repo` shows each `ok` write (`levels` set for those), polling until all do or the call's shared wait
   * ends: a put its new nonce, a remove nothing there, a mkdir a folder, a prune every folder it removed gone.
   */
  private async waitVisible(writes: readonly RepoWrite[], levels: ReadonlyArray<number | undefined>): Promise<boolean[]> {
    const seen = writes.map((_, i) => levels[i] === undefined);
    const deadline = performance.now() + this.visibleWaitMs;
    for (;;) {
      for (let i = 0; i < writes.length; i++) {
        if (!seen[i] && !this.aborted) seen[i] = await this.shows(writes[i], levels[i]!);
      }
      if (seen.every(Boolean) || this.aborted || performance.now() >= deadline) break;
      await sleep(Math.min(this.visiblePollMs, Math.max(0, deadline - performance.now())));
    }
    // An op that was not ok stays as the host answered; only ok ones read `seen`.
    return seen;
  }

  private async shows(w: RepoWrite, levels: number): Promise<boolean> {
    const parts = w.repoRel.split('/');
    const abs = (n: number) => join(this.deps.repoRoot, ...parts.slice(0, n));
    switch (w.op) {
      case 'put':
        return (await readCipherNonce(this.fs, abs(parts.length)).catch(() => undefined)) === parseHeader(w.data).nonce.toString('hex');
      case 'remove':
        return (await this.kind(abs(parts.length))) === 'absent';
      case 'mkdir':
        return (await this.kind(abs(parts.length))) === 'dir';
      case 'prune':
        for (let k = 0; k < Math.min(levels, parts.length); k++) {
          if ((await this.kind(abs(parts.length - k))) !== 'absent') return false;
        }
        return true;
    }
  }

  private async kind(abs: string): Promise<'absent' | 'dir' | 'other'> {
    try {
      const st = await this.fs.lstat(abs);
      return st.isDirectory() ? 'dir' : 'other';
    } catch (err) {
      return ['ENOENT', 'ENOTDIR'].includes(errorCode(err) ?? '') ? 'absent' : 'other';
    }
  }
}
