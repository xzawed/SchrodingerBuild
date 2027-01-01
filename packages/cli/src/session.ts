import { createInterface } from 'node:readline';
import { StringDecoder } from 'node:string_decoder';
import {
  ApiError,
  SessionMonitor,
  type EndClassifier,
  type EndReason,
  type LoginTokens,
  type MonitorClock,
  type ServerClient,
  type SessionStatus,
} from '@sbuild/edit-client';
import { until } from './job.js';
import type { RunAccess } from './run-access.js';
import { SESSION_CHECK_MS, UNREACHABLE_MS } from './timing.js';

export interface Prompter {
  line(prompt: string, signal?: AbortSignal): Promise<string>;
  /** Read without echo on a terminal; the answer is used once and kept nowhere. */
  secret(prompt: string, signal?: AbortSignal): Promise<string>;
  /** No more questions: a pipe is destroyed, a terminal is paused. */
  close(): void;
}

/** Ctrl+C at a login question. */
export class PromptCancelled extends Error {
  constructor() {
    super('cancelled');
    this.name = 'PromptCancelled';
  }
}

/** The input ended before a question was answered: a pipe with too few lines, or Ctrl+D. */
export class InputEnded extends Error {
  constructor() {
    super('input ended');
    this.name = 'InputEnded';
  }
}

/** The answer to the OTP question is not six digits. The server would refuse it with a code that does not say so. */
export class OtpFormatError extends Error {
  constructor() {
    super('not six digits');
    this.name = 'OtpFormatError';
  }
}

/** Refresh when the access token has this little left. */
const REFRESH_MARGIN_MS = 60_000;

const REVOKED_CODES = new Set(['INVALID_TOKEN', 'REFRESH_REUSED', 'USER_DISABLED']);

/** The login session's ends: a revoked family or session epoch, a reused refresh token, a disabled account. */
export const CLI_END_CLASSIFIER: EndClassifier = (code) => (REVOKED_CODES.has(code) ? 'revoked' : undefined);

/**
 * The CLI's login session, in memory only, for as long as a build or a run lasts (design 5.6).
 * Its end decides when the containers stop: the refresh token's expiry is the session's.
 */
export class CliSession {
  readonly #client: ServerClient;
  readonly #now: () => number;
  #tokens: LoginTokens | undefined;
  /** One check at a time: two refreshes of the same token would be a reuse, and the server would revoke the family. */
  #checking: Promise<SessionStatus> | undefined;

  private constructor(client: ServerClient, tokens: LoginTokens, now: () => number) {
    this.#client = client;
    this.#now = now;
    this.#tokens = checked(tokens, 'login');
  }

  /**
   * Asks the three questions and logs in. Each question ends as soon as `signal` aborts (Ctrl+C, or
   * the job's output closed): readline catches Ctrl+C only on a terminal, and with a piped stdin the
   * question would wait for a line that never comes. The signal is passed into the prompter so a TTY
   * question also leaves raw mode — `until` rejecting on its own would exit while the terminal was
   * still raw (`sbuild build 2>&1 | head` during the prompt). A cancelled job sends no login, so no
   * OTP is spent. The request itself is not cut short here, so a session the server made can be logged out.
   */
  static async login(client: ServerClient, prompter: Prompter, now: () => number = Date.now, signal?: AbortSignal): Promise<CliSession> {
    const ask = <T>(question: Promise<T>): Promise<T> => {
      if (signal === undefined) return question;
      question.catch(() => undefined);
      return until(question, signal);
    };
    const email = (await ask(prompter.line('Email: ', signal))).trim();
    const password = await ask(prompter.secret('Password: ', signal));
    // Many authenticator apps show the code in two groups.
    const otp = (await ask(prompter.line('OTP code: ', signal))).replace(/\s+/g, '');
    signal?.throwIfAborted();
    if (!/^\d{6}$/.test(otp)) throw new OtpFormatError();
    return new CliSession(client, await client.login(email, password, otp), now);
  }

  get accessToken(): string {
    return this.#live().accessToken;
  }

  /** The session's lifetime as the tokens say, without a request. */
  status(): SessionStatus {
    const tokens = this.#live();
    const remaining = Date.parse(tokens.refreshExpiresAt) - this.#now();
    return { expiresAt: tokens.refreshExpiresAt, expiresInSec: Math.max(0, Math.floor(remaining / 1000)) };
  }

  /**
   * One heartbeat: refresh when the access token is about to expire, then GET /me. A refresh that
   * fails on the network keeps the old token for the next check; if the server had rotated it, that
   * check gets REFRESH_REUSED and the session ends as revoked, which fails safe (docs/cli.md).
   */
  check(): Promise<SessionStatus> {
    this.#checking ??= this.#check().finally(() => {
      this.#checking = undefined;
    });
    return this.#checking;
  }

  /** Best effort: the job is over either way. Afterwards the session holds no token. */
  async logout(): Promise<void> {
    const tokens = this.#tokens;
    this.#tokens = undefined;
    if (tokens === undefined) return;
    try {
      await this.#client.logout(tokens.refreshToken);
    } catch {
      // The family expires on its own.
    }
  }

  async #check(): Promise<SessionStatus> {
    let refreshed = false;
    if (Date.parse(this.#live().accessExpiresAt) - this.#now() <= REFRESH_MARGIN_MS) {
      await this.#refresh();
      refreshed = true;
    }
    try {
      await this.#client.me(this.#live().accessToken);
    } catch (err) {
      // An access token can expire early by the server's clock; one refresh tells that from a revocation.
      if (!(err instanceof ApiError) || err.code !== 'INVALID_TOKEN' || refreshed) throw err;
      await this.#refresh();
      await this.#client.me(this.#live().accessToken);
    }
    return this.status();
  }

  #live(): LoginTokens {
    if (this.#tokens === undefined) throw new ApiError('session', 401, 'INVALID_TOKEN');
    return this.#tokens;
  }

  async #refresh(): Promise<void> {
    const tokens = checked(await this.#client.refresh(this.#live().refreshToken), 'refresh');
    // A logout while the refresh ran wins.
    if (this.#tokens !== undefined) this.#tokens = tokens;
  }
}

function checked(tokens: LoginTokens, call: string): LoginTokens {
  if (Number.isNaN(Date.parse(tokens.accessExpiresAt)) || Number.isNaN(Date.parse(tokens.refreshExpiresAt))) {
    throw new ApiError(call, 200, 'BAD_RESPONSE');
  }
  return tokens;
}

/**
 * Starts the M2 session loop on a login or a deploy credential: checks every SESSION_CHECK_MS, unreachable
 * after UNREACHABLE_MS. `onStatus` gets the status known now, then that of every check that succeeds.
 */
export function monitorSession(
  s: Pick<RunAccess, 'status' | 'check'>,
  onEnd: (reason: EndReason) => void,
  clock?: MonitorClock,
  classify: EndClassifier = CLI_END_CLASSIFIER,
  onStatus?: (s: SessionStatus) => void,
): SessionMonitor<SessionStatus> {
  const monitor = new SessionMonitor<SessionStatus>({
    heartbeat: () => s.check(),
    clock,
    intervalMs: SESSION_CHECK_MS,
    unreachableMs: UNREACHABLE_MS,
    classify,
  });
  monitor.onEnd((reason) => onEnd(reason));
  const first = s.status();
  if (onStatus !== undefined) {
    monitor.onStatus(onStatus);
    onStatus(first);
  }
  monitor.start(first);
  return monitor;
}

/** `signal.reason` when it is an Error; otherwise the same cancellation as Ctrl+C at a prompt. */
function abortError(signal: AbortSignal): Error {
  return signal.reason instanceof Error ? signal.reason : new PromptCancelled();
}

/**
 * Asks on the terminal. A secret is read in raw mode with no echo. When stdin is not a terminal
 * (a pipe), each answer is the next line, so a script can feed email, password and OTP.
 * An aborted `signal` ends the question and puts the terminal back the way it was.
 */
export function terminalPrompter(input: NodeJS.ReadStream, output: NodeJS.WriteStream): Prompter {
  return input.isTTY ? ttyPrompter(input, output) : pipePrompter(input, output);
}

/** No answer is this long; without a limit a stream with no line break would fill the memory. */
const MAX_LINE_CHARS = 64 * 1024;

function pipePrompter(input: NodeJS.ReadStream, output: NodeJS.WritableStream): Prompter {
  let buffered = '';
  let ended = false;
  const waiting: { resolve: (line: string) => void; reject: (err: Error) => void }[] = [];
  const pump = () => {
    while (waiting.length > 0) {
      const i = buffered.indexOf('\n');
      if (i >= 0) {
        const line = buffered.slice(0, i).replace(/\r$/, '');
        buffered = buffered.slice(i + 1);
        waiting.shift()!.resolve(line);
      } else if (ended) {
        const rest = buffered;
        buffered = '';
        if (rest !== '') waiting.shift()!.resolve(rest);
        else waiting.shift()!.reject(new InputEnded());
      } else if (buffered.length > MAX_LINE_CHARS) {
        buffered = '';
        ended = true;
        input.destroy();
      } else {
        return;
      }
    }
    // Paused between questions, so a finished prompter does not keep the process alive.
    input.pause();
  };
  input.setEncoding('utf8');
  input.on('data', (text: string) => {
    buffered += text;
    pump();
  });
  input.on('end', () => {
    ended = true;
    pump();
  });
  input.on('error', () => {
    ended = true;
    pump();
  });
  input.pause();
  const next = (prompt: string, signal?: AbortSignal) =>
    new Promise<string>((resolve, reject) => {
      if (signal?.aborted) {
        reject(abortError(signal));
        return;
      }
      let settled = false;
      const slot = {
        resolve: (line: string) => {
          if (settled) return;
          settled = true;
          signal?.removeEventListener('abort', onAbort);
          output.write('\n');
          resolve(line);
        },
        reject: (err: Error) => {
          if (settled) return;
          settled = true;
          signal?.removeEventListener('abort', onAbort);
          reject(err);
        },
      };
      const onAbort = () => {
        const i = waiting.indexOf(slot);
        if (i >= 0) waiting.splice(i, 1);
        input.pause();
        slot.reject(abortError(signal!));
      };
      signal?.addEventListener('abort', onAbort);
      output.write(prompt);
      if (settled) return;
      waiting.push(slot);
      input.resume();
      pump();
    });
  const close = () => {
    buffered = '';
    ended = true;
    input.destroy();
    pump();
  };
  return { line: next, secret: next, close };
}

function ttyPrompter(input: NodeJS.ReadStream, output: NodeJS.WriteStream): Prompter {
  return {
    line: (prompt, signal) =>
      new Promise<string>((resolve, reject) => {
        if (signal?.aborted) {
          reject(abortError(signal));
          return;
        }
        // Readline turns the TTY raw. Closing it is what puts the mode back; an abort that only
        // rejects the caller (job.ts `until`) would process.exit and leave the shell raw.
        const rl = createInterface({ input, output, terminal: true });
        let settled = false;
        const stop = (err?: Error) => {
          if (settled) return;
          settled = true;
          signal?.removeEventListener('abort', onAbort);
          rl.close();
          if (err) reject(err);
          else reject(new PromptCancelled());
        };
        const onAbort = () => stop(abortError(signal!));
        signal?.addEventListener('abort', onAbort);
        rl.once('SIGINT', () => stop(new PromptCancelled()));
        // Ctrl+D on an empty line (or stdin ending) closes readline without calling the question back;
        // without this the login would wait for an answer that never comes. Same error as secret().
        rl.once('close', () => stop(new InputEnded()));
        rl.question(prompt, (answer) => {
          if (settled) return;
          settled = true;
          signal?.removeEventListener('abort', onAbort);
          rl.close();
          resolve(answer);
        });
      }),
    secret: (prompt, signal) =>
      new Promise<string>((resolve, reject) => {
        if (signal?.aborted) {
          reject(abortError(signal));
          return;
        }
        const wasRaw = input.isRaw;
        // A multi-byte character can arrive split across two chunks.
        const decoder = new StringDecoder('utf8');
        let value = '';
        let settled = false;
        const finish = (err?: Error) => {
          if (settled) return;
          settled = true;
          signal?.removeEventListener('abort', onAbort);
          input.removeListener('data', onData);
          input.setRawMode(wasRaw);
          input.pause();
          output.write('\n');
          if (err) reject(err);
          else resolve(value);
        };
        const onAbort = () => finish(abortError(signal!));
        const onData = (chunk: Buffer | string) => {
          const text = typeof chunk === 'string' ? chunk : decoder.write(chunk);
          for (const ch of text) {
            if (ch === '\r' || ch === '\n') return finish();
            if (ch === '\u0003') return finish(new PromptCancelled());
            if (ch === '\u007f' || ch === '\b') value = Array.from(value).slice(0, -1).join('');
            else if (ch === '\u0004' && value === '') return finish(new InputEnded());
            else if (ch >= ' ') value += ch;
          }
        };
        // Listen before the prompt is written: a closed pipe can abort from that write.
        signal?.addEventListener('abort', onAbort);
        input.setRawMode(true);
        input.on('data', onData);
        input.resume();
        output.write(prompt);
      }),
    close: () => {
      input.pause();
    },
  };
}
