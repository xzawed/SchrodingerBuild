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
import { SESSION_CHECK_MS, UNREACHABLE_MS } from './timing.js';

export interface Prompter {
  line(prompt: string): Promise<string>;
  /** Read without echo on a terminal; the answer is used once and kept nowhere. */
  secret(prompt: string): Promise<string>;
}

/** Ctrl+C at a login question. */
export class PromptCancelled extends Error {
  constructor() {
    super('cancelled');
    this.name = 'PromptCancelled';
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
   * question would wait for a line that never comes. A cancelled job sends no login, so no OTP is
   * spent. The request itself is not cut short here, so a session the server made can be logged out.
   */
  static async login(client: ServerClient, prompter: Prompter, now: () => number = Date.now, signal?: AbortSignal): Promise<CliSession> {
    const ask = <T>(question: Promise<T>): Promise<T> => {
      if (signal === undefined) return question;
      question.catch(() => undefined);
      return until(question, signal);
    };
    const email = (await ask(prompter.line('Email: '))).trim();
    const password = await ask(prompter.secret('Password: '));
    const otp = (await ask(prompter.line('OTP code: '))).trim();
    signal?.throwIfAborted();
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

/** Starts the M2 session loop on the CLI session: checks every SESSION_CHECK_MS, unreachable after UNREACHABLE_MS. */
export function monitorSession(s: CliSession, onEnd: (reason: EndReason) => void, clock?: MonitorClock): SessionMonitor<SessionStatus> {
  const monitor = new SessionMonitor<SessionStatus>({
    heartbeat: () => s.check(),
    clock,
    intervalMs: SESSION_CHECK_MS,
    unreachableMs: UNREACHABLE_MS,
    classify: CLI_END_CLASSIFIER,
  });
  monitor.onEnd((reason) => onEnd(reason));
  monitor.start(s.status());
  return monitor;
}

/**
 * Asks on the terminal. A secret is read in raw mode with no echo. When stdin is not a terminal
 * (a pipe), each answer is the next line, so a script can feed email, password and OTP.
 */
export function terminalPrompter(input: NodeJS.ReadStream, output: NodeJS.WriteStream): Prompter {
  return input.isTTY ? ttyPrompter(input, output) : pipePrompter(input, output);
}

function pipePrompter(input: NodeJS.ReadableStream, output: NodeJS.WritableStream): Prompter {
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
        else waiting.shift()!.reject(new Error('input ended'));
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
  const next = (prompt: string) =>
    new Promise<string>((resolve, reject) => {
      output.write(prompt);
      waiting.push({
        resolve: (line) => {
          output.write('\n');
          resolve(line);
        },
        reject,
      });
      input.resume();
      pump();
    });
  return { line: next, secret: next };
}

function ttyPrompter(input: NodeJS.ReadStream, output: NodeJS.WriteStream): Prompter {
  return {
    line: (prompt) =>
      new Promise<string>((resolve, reject) => {
        const rl = createInterface({ input, output, terminal: true });
        rl.once('SIGINT', () => {
          rl.close();
          reject(new PromptCancelled());
        });
        rl.question(prompt, (answer) => {
          rl.close();
          resolve(answer);
        });
      }),
    secret: (prompt) =>
      new Promise<string>((resolve, reject) => {
        output.write(prompt);
        const wasRaw = input.isRaw;
        // A multi-byte character can arrive split across two chunks.
        const decoder = new StringDecoder('utf8');
        let value = '';
        const finish = (err?: Error) => {
          input.removeListener('data', onData);
          input.setRawMode(wasRaw);
          input.pause();
          output.write('\n');
          if (err) reject(err);
          else resolve(value);
        };
        const onData = (chunk: Buffer | string) => {
          const text = typeof chunk === 'string' ? chunk : decoder.write(chunk);
          for (const ch of text) {
            if (ch === '\r' || ch === '\n') return finish();
            if (ch === '\u0003') return finish(new PromptCancelled());
            if (ch === '\u0004' && value === '') return finish(new Error('input ended'));
            if (ch === '\u007f' || ch === '\b') value = Array.from(value).slice(0, -1).join('');
            else if (ch >= ' ') value += ch;
          }
        };
        input.setRawMode(true);
        input.on('data', onData);
        input.resume();
      }),
  };
}
