import { PassThrough, Writable } from 'node:stream';
import { ServerClient, type EndReason, type MonitorClock } from '@sbuild/edit-client';
import { afterEach, describe, expect, test, vi } from 'vitest';
import {
  CLI_END_CLASSIFIER,
  CliSession,
  InputEnded,
  monitorSession,
  OtpFormatError,
  PromptCancelled,
  terminalPrompter,
  type Prompter,
} from '../src/session.js';
import { SESSION_CHECK_MS, UNREACHABLE_MS } from '../src/timing.js';

const T0 = Date.parse('2026-11-28T12:00:00.000Z');
const MINUTE = 60_000;

class FakeClock implements MonitorClock {
  t = T0;
  #seq = 0;
  #timers: { at: number; seq: number; fn: () => void }[] = [];

  now(): number {
    return this.t;
  }

  setTimeout(fn: () => void, ms: number): () => void {
    const timer = { at: this.t + ms, seq: this.#seq++, fn };
    this.#timers.push(timer);
    return () => {
      this.#timers = this.#timers.filter((x) => x !== timer);
    };
  }

  async advance(ms: number): Promise<void> {
    const target = this.t + ms;
    for (;;) {
      const next = this.#timers.filter((x) => x.at <= target).sort((a, b) => a.at - b.at || a.seq - b.seq)[0];
      if (!next) break;
      this.#timers = this.#timers.filter((x) => x !== next);
      this.t = next.at;
      next.fn();
      await settle();
    }
    this.t = target;
    await settle();
  }
}

const settle = async () => {
  for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r));
};

/** The auth routes of the server, kept on the fake clock. Access tokens stay valid until they expire, as JWTs do. */
class FakeServer {
  readonly calls: string[] = [];
  readonly bodies: unknown[] = [];
  refreshExpiresAt = T0 + 8 * 60 * MINUTE;
  revoked = false;
  down = false;
  loseNextRefreshReply = false;
  logoutFails = false;
  /** The server stops taking an access token this long before the time it told. */
  accessEndsEarlyMs = 0;
  /** Holds the reply of a refresh until the promise settles. */
  refreshGate: Promise<void> = Promise.resolve();
  #n = 0;
  #access = new Map<string, number>();
  #current = '';
  #used = new Set<string>();

  constructor(private readonly clock: FakeClock) {}

  fetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const method = init?.method ?? 'GET';
    const path = new URL(String(input)).pathname;
    this.calls.push(`${method} ${path}`);
    if (this.down) throw new TypeError('fetch failed');
    const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as Record<string, string>) : {};
    this.bodies.push(body);
    const bearer = new Headers(init?.headers).get('authorization')?.slice('Bearer '.length) ?? '';
    const reply = (status: number, value?: unknown) =>
      new Response(value === undefined ? null : JSON.stringify(value), { status });
    if (path === '/auth/login') return reply(200, this.#issue());
    if (path === '/auth/refresh') {
      const token = body.refreshToken!;
      if (this.revoked) return reply(401, { error: 'INVALID_TOKEN' });
      if (this.#used.has(token)) return reply(401, { error: 'REFRESH_REUSED' });
      if (token !== this.#current) return reply(401, { error: 'INVALID_TOKEN' });
      this.#used.add(token);
      const tokens = this.#issue();
      await this.refreshGate;
      if (this.loseNextRefreshReply) {
        // The server rotated the token; only the reply is lost.
        this.loseNextRefreshReply = false;
        throw new TypeError('fetch failed');
      }
      return reply(200, tokens);
    }
    if (path === '/me') {
      const expires = this.#access.get(bearer);
      if (this.revoked || expires === undefined || this.clock.t >= expires) return reply(401, { error: 'INVALID_TOKEN' });
      return reply(200, { id: 'u1', email: 'dev@test.local', role: 'developer' });
    }
    if (path === '/auth/logout') return this.logoutFails ? reply(500, { error: 'INTERNAL' }) : reply(204);
    return reply(404, { error: 'NOT_FOUND' });
  };

  get refreshes(): number {
    return this.calls.filter((c) => c === 'POST /auth/refresh').length;
  }

  #issue() {
    const n = ++this.#n;
    const accessExpiresAt = this.clock.t + 15 * MINUTE;
    this.#access.set(`a${n}`, accessExpiresAt - this.accessEndsEarlyMs);
    this.#current = `r${n}`;
    return {
      accessToken: `a${n}`,
      accessExpiresAt: new Date(accessExpiresAt).toISOString(),
      refreshToken: `r${n}`,
      refreshExpiresAt: new Date(this.refreshExpiresAt).toISOString(),
    };
  }
}

const answers = (...lines: string[]): Prompter => ({
  line: async () => lines.shift()!,
  secret: async () => lines.shift()!,
  close: () => undefined,
});

let stopMonitor: (() => void) | undefined;
afterEach(() => {
  stopMonitor?.();
  stopMonitor = undefined;
});

async function setup(edit: (server: FakeServer) => void = () => undefined) {
  const clock = new FakeClock();
  const server = new FakeServer(clock);
  edit(server);
  const client = new ServerClient('https://sbuild.example.test', { fetch: server.fetch, client: 'cli' });
  const session = await CliSession.login(client, answers('dev@test.local', 'pw', '123456'), () => clock.t);
  const ends: EndReason[] = [];
  const monitor = monitorSession(session, (reason) => ends.push(reason), clock);
  stopMonitor = () => monitor.stop();
  return { clock, server, session, ends };
}

describe('CliSession', () => {
  test('logs in with the three answers and checks nothing until the first interval', async () => {
    const { server, session } = await setup();

    expect(server.calls).toEqual(['POST /auth/login']);
    expect(server.bodies[0]).toEqual({ email: 'dev@test.local', password: 'pw', totp: '123456' });
    expect(session.accessToken).toBe('a1');
  });

  test('white space in the OTP answer is left out, and the password goes as it was typed', async () => {
    const bodies: unknown[] = [];
    for (const otp of ['123 456', ' 123456\t', '123\u00a0456']) {
      const server = new FakeServer(new FakeClock());
      const client = new ServerClient('https://sbuild.example.test', { fetch: server.fetch, client: 'cli' });
      await CliSession.login(client, answers('dev@test.local ', ' p w ', otp), () => T0);
      bodies.push(server.bodies[0]);
    }
    for (const body of bodies) expect(body).toEqual({ email: 'dev@test.local', password: ' p w ', totp: '123456' });
  });

  test('an OTP that is not six digits is refused without a request', async () => {
    for (const otp of ['12345', '1234567', '12345a', '\uff11\uff12\uff13\uff14\uff15\uff16', '']) {
      const server = new FakeServer(new FakeClock());
      const client = new ServerClient('https://sbuild.example.test', { fetch: server.fetch, client: 'cli' });
      const login = CliSession.login(client, answers('dev@test.local', 'pw', otp), () => T0);
      await expect(login, otp).rejects.toBeInstanceOf(OtpFormatError);
      expect(server.calls, otp).toEqual([]);
    }
  });

  test('refreshes the access token before it expires', async () => {
    const { clock, server, session, ends } = await setup();

    await clock.advance(SESSION_CHECK_MS);
    expect(server.refreshes).toBe(0);
    expect(server.calls.at(-1)).toBe('GET /me');
    // The access token lasts 15 minutes; the check at 14:00 is within 60 s of it.
    await clock.advance(14 * MINUTE - SESSION_CHECK_MS);

    expect(server.refreshes).toBe(1);
    expect(session.accessToken).toBe('a2');
    expect(server.calls.slice(-2)).toEqual(['POST /auth/refresh', 'GET /me']);
    expect(ends).toEqual([]);
  });

  test('an access token the server refuses before its time is refreshed once, and the session goes on', async () => {
    const { clock, server, session, ends } = await setup((s) => (s.accessEndsEarlyMs = 14 * MINUTE));

    await clock.advance(MINUTE);

    expect(server.calls.slice(-3)).toEqual(['GET /me', 'POST /auth/refresh', 'GET /me']);
    expect(server.refreshes).toBe(1);
    expect(session.accessToken).toBe('a2');
    expect(ends).toEqual([]);
  });

  test('a logout while a refresh runs wins: the new tokens are not kept and nothing more is asked', async () => {
    const { clock, server, session } = await setup();
    stopMonitor?.();
    clock.t += 14 * MINUTE + 30_000;
    let answer!: () => void;
    server.refreshGate = new Promise((r) => (answer = r));
    const check = session.check();
    check.catch(() => undefined);
    await settle();
    expect(server.calls.at(-1)).toBe('POST /auth/refresh');

    await session.logout();
    answer();

    await expect(check).rejects.toMatchObject({ code: 'INVALID_TOKEN' });
    expect(() => session.accessToken).toThrow();
    expect(server.calls).toEqual(['POST /auth/login', 'POST /auth/refresh', 'POST /auth/logout']);
  });

  test('ends as revoked when me returns INVALID_TOKEN and refresh fails', async () => {
    const { clock, server, ends } = await setup();
    server.revoked = true;

    await clock.advance(SESSION_CHECK_MS);

    expect(ends).toEqual(['revoked']);
    expect(server.calls.slice(-2)).toEqual(['GET /me', 'POST /auth/refresh']);
  });

  test('ends as expired at refreshExpiresAt', async () => {
    const { clock, ends } = await setup((s) => (s.refreshExpiresAt = T0 + 100_000));

    await clock.advance(99_000);
    expect(ends).toEqual([]);
    await clock.advance(1_000);

    expect(ends).toEqual(['expired']);
  });

  test('network failures shorter than UNREACHABLE_MS do not end the session', async () => {
    const { clock, server, ends } = await setup();
    server.down = true;

    await clock.advance(200_000);
    server.down = false;
    await clock.advance(300_000);

    expect(ends).toEqual([]);
  });

  test('network failures longer than UNREACHABLE_MS end the session as unreachable', async () => {
    const { clock, server, ends } = await setup();
    server.down = true;

    await clock.advance(UNREACHABLE_MS - 1);
    expect(ends).toEqual([]);
    await clock.advance(1);

    expect(ends).toEqual(['unreachable']);
  });

  test('a refresh retried after a lost reply ends the session as revoked', async () => {
    const { clock, server, ends } = await setup();
    server.loseNextRefreshReply = true;

    await clock.advance(14 * MINUTE);
    // The server rotated the token but the reply was lost: a failed check, not an end.
    expect(server.refreshes).toBe(1);
    expect(ends).toEqual([]);
    await clock.advance(SESSION_CHECK_MS);

    // The same refresh token again is a reuse; the server revokes the family, so the CLI stops.
    expect(server.refreshes).toBe(2);
    expect(ends).toEqual(['revoked']);
  });

  test('concurrent checks share one refresh', async () => {
    const { clock, server, session } = await setup();
    stopMonitor?.();
    clock.t += 14 * MINUTE + 30_000;

    const both = await Promise.all([session.check(), session.check()]);

    expect(server.refreshes).toBe(1);
    expect(both[0]).toEqual(both[1]);
    expect(session.accessToken).toBe('a2');
  });

  test('after logout the session no longer checks or hands out a token', async () => {
    const { server, session } = await setup();
    stopMonitor?.();

    await session.logout();

    await expect(session.check()).rejects.toThrow();
    expect(() => session.accessToken).toThrow();
    expect(server.calls.filter((c) => c === 'GET /me')).toHaveLength(0);
  });

  test('logout is best effort', async () => {
    const failing = await setup();
    failing.server.logoutFails = true;
    await expect(failing.session.logout()).resolves.toBeUndefined();
    expect(failing.server.calls.filter((c) => c === 'POST /auth/logout')).toHaveLength(1);
    expect(failing.server.bodies.at(-1)).toEqual({ refreshToken: 'r1' });
    stopMonitor?.();

    const offline = await setup();
    offline.server.down = true;
    await expect(offline.session.logout()).resolves.toBeUndefined();
    expect(offline.server.calls.filter((c) => c === 'POST /auth/logout')).toHaveLength(1);
    // A second logout sends nothing: the session already gave up its tokens.
    await expect(offline.session.logout()).resolves.toBeUndefined();
    expect(offline.server.calls.filter((c) => c === 'POST /auth/logout')).toHaveLength(1);
  });

  test('the end classifier turns only the account codes into revoked', () => {
    for (const code of ['INVALID_TOKEN', 'REFRESH_REUSED', 'USER_DISABLED']) expect(CLI_END_CLASSIFIER(code)).toBe('revoked');
    for (const code of ['EDIT_SESSION_REVOKED', 'RATE_LIMITED', 'HTTP_500', 'BAD_RESPONSE']) expect(CLI_END_CLASSIFIER(code)).toBeUndefined();
  });
});

describe('terminalPrompter', () => {
  test('a TTY secret is read raw, decodes UTF-8 split across chunks and restores the mode', async () => {
    const input = Object.assign(new PassThrough(), { isTTY: true, isRaw: false, setRawMode: vi.fn() });
    input.setRawMode.mockImplementation((mode: boolean) => {
      input.isRaw = mode;
      return input;
    });
    const output = new PassThrough();
    let shown = '';
    output.on('data', (d: Buffer) => (shown += d.toString()));
    const prompter = terminalPrompter(input as unknown as NodeJS.ReadStream, output as unknown as NodeJS.WriteStream);
    const secret = Buffer.from('pä€\r', 'utf8');

    const answer = prompter.secret('Password: ');
    // Split inside the two-byte ä and inside the three-byte €.
    for (const piece of [secret.subarray(0, 2), secret.subarray(2, 4), secret.subarray(4)]) {
      input.write(piece);
      await new Promise((r) => setImmediate(r));
    }

    expect(await answer).toBe('pä€');
    expect(input.setRawMode.mock.calls).toEqual([[true], [false]]);
    expect(shown).toBe('Password: \n');
  });

  test('Backspace takes back one character of a TTY secret, and Ctrl+C ends it with the terminal put back', async () => {
    const ask = () => {
      const input = Object.assign(new PassThrough(), { isTTY: true, isRaw: false, setRawMode: vi.fn() });
      input.setRawMode.mockImplementation((mode: boolean) => {
        input.isRaw = mode;
        return input;
      });
      const output = new PassThrough();
      let shown = '';
      output.on('data', (d: Buffer) => (shown += d.toString()));
      const prompter = terminalPrompter(input as unknown as NodeJS.ReadStream, output as unknown as NodeJS.WriteStream);
      return { input, answer: prompter.secret('Password: '), shown: () => shown };
    };
    const typed = ask();
    // DEL and BS, a character of four bytes, and one more Backspace than there are characters.
    typed.input.write('x\u007f\u007fpw\u{1f511}\u007f1\b2\r');
    expect(await typed.answer).toBe('pw2');
    expect(typed.input.setRawMode.mock.calls).toEqual([[true], [false]]);

    const cancelled = ask();
    cancelled.input.write('pw\u0003more\r');
    await expect(cancelled.answer).rejects.toBeInstanceOf(PromptCancelled);
    expect(cancelled.input.setRawMode.mock.calls).toEqual([[true], [false]]);
    expect(cancelled.input.isPaused()).toBe(true);
    for (const t of [typed, cancelled]) expect(t.shown()).toBe('Password: \n');
  });

  test('a piped line that never ends is given up, not collected', async () => {
    const pipe = new PassThrough();
    const prompter = terminalPrompter(pipe as unknown as NodeJS.ReadStream, new PassThrough() as unknown as NodeJS.WriteStream);
    const answer = prompter.secret('A: ');
    pipe.write('x'.repeat(65 * 1024));
    await expect(answer).rejects.toThrow('input ended');
    expect(pipe.destroyed).toBe(true);
  });

  test('close destroys a pipe, pauses a terminal, and a later question on a closed pipe is refused', async () => {
    const output = new PassThrough() as unknown as NodeJS.WriteStream;
    const pipe = new PassThrough();
    const piped = terminalPrompter(pipe as unknown as NodeJS.ReadStream, output);
    pipe.write('one\ntwo\n');
    expect(await piped.line('A: ')).toBe('one');
    piped.close();
    expect(pipe.destroyed).toBe(true);
    await expect(piped.line('B: ')).rejects.toBeInstanceOf(InputEnded);

    const tty = Object.assign(new PassThrough(), { isTTY: true, isRaw: false, setRawMode: () => undefined });
    tty.resume();
    terminalPrompter(tty as unknown as NodeJS.ReadStream, output).close();
    expect(tty.isPaused()).toBe(true);
    expect(tty.destroyed).toBe(false);
  });

  test('a non-TTY prompter reads email, password and OTP lines', async () => {
    const input = new PassThrough();
    const output = new PassThrough();
    let shown = '';
    output.on('data', (d: Buffer) => (shown += d.toString()));
    input.end('dev@test.local\r\npass word\n123456\n');
    const prompter = terminalPrompter(input as unknown as NodeJS.ReadStream, output as unknown as NodeJS.WriteStream);

    expect(await prompter.line('Email: ')).toBe('dev@test.local');
    expect(await prompter.secret('Password: ')).toBe('pass word');
    expect(await prompter.line('OTP: ')).toBe('123456');

    expect(shown).toContain('Email: ');
    expect(shown).toContain('Password: ');
    expect(shown).not.toContain('pass word');
    await expect(prompter.line('More: ')).rejects.toBeInstanceOf(InputEnded);
  });

  test('aborting a TTY question or secret puts the terminal back and an already-aborted one never takes it', async () => {
    const tty = () => {
      const input = Object.assign(new PassThrough(), { isTTY: true, isRaw: false, setRawMode: vi.fn() });
      input.setRawMode.mockImplementation((mode: boolean) => {
        input.isRaw = mode;
        return input;
      });
      return input;
    };
    const email = tty();
    const prompter = terminalPrompter(email as unknown as NodeJS.ReadStream, new PassThrough() as unknown as NodeJS.WriteStream);
    const emailAbort = new AbortController();
    const emailQuestion = prompter.line('Email: ', emailAbort.signal);
    expect(email.isRaw).toBe(true);
    emailAbort.abort(new PromptCancelled());
    await expect(emailQuestion).rejects.toBeInstanceOf(PromptCancelled);
    expect(email.setRawMode.mock.calls).toEqual([[true], [false]]);
    expect(email.isRaw).toBe(false);

    const secretInput = tty();
    const secrets = terminalPrompter(secretInput as unknown as NodeJS.ReadStream, new PassThrough() as unknown as NodeJS.WriteStream);
    const secretAbort = new AbortController();
    const secretQuestion = secrets.secret('Password: ', secretAbort.signal);
    expect(secretInput.isRaw).toBe(true);
    secretAbort.abort(new PromptCancelled());
    await expect(secretQuestion).rejects.toBeInstanceOf(PromptCancelled);
    expect(secretInput.isRaw).toBe(false);

    const idle = tty();
    const idlePrompter = terminalPrompter(idle as unknown as NodeJS.ReadStream, new PassThrough() as unknown as NodeJS.WriteStream);
    await expect(idlePrompter.line('Email: ', AbortSignal.abort(new PromptCancelled()))).rejects.toBeInstanceOf(PromptCancelled);
    await expect(idlePrompter.secret('Password: ', AbortSignal.abort(new PromptCancelled()))).rejects.toBeInstanceOf(PromptCancelled);
    expect(idle.setRawMode).not.toHaveBeenCalled();
  });

  test('aborting a piped question rejects it and pauses stdin', async () => {
    const input = new PassThrough();
    const prompter = terminalPrompter(input as unknown as NodeJS.ReadStream, new PassThrough() as unknown as NodeJS.WriteStream);
    const ac = new AbortController();
    const pending = prompter.line('Email: ', ac.signal);
    expect(input.isPaused()).toBe(false);
    ac.abort(new PromptCancelled());
    await expect(pending).rejects.toBeInstanceOf(PromptCancelled);
    expect(input.isPaused()).toBe(true);
  });

  test('Ctrl+D on an empty TTY question ends it instead of waiting forever, and the terminal goes back', async () => {
    const input = Object.assign(new PassThrough(), { isTTY: true, isRaw: false, setRawMode: vi.fn() });
    input.setRawMode.mockImplementation((mode: boolean) => {
      input.isRaw = mode;
      return input;
    });
    const prompter = terminalPrompter(input as unknown as NodeJS.ReadStream, new PassThrough() as unknown as NodeJS.WriteStream);
    const question = prompter.line('Email: ');
    input.write('\u0004');
    const outcome = await Promise.race([
      question.then(
        () => 'answered',
        (err: Error) => err,
      ),
      new Promise((r) => setTimeout(() => r('still waiting'), 500)),
    ]);
    expect(outcome).toBeInstanceOf(InputEnded);
    expect(input.setRawMode.mock.calls).toEqual([[true], [false]]);

    const secret = prompter.secret('Password: ');
    input.write('\u0004');
    await expect(secret).rejects.toBeInstanceOf(InputEnded);
  });

  test('an abort fired by the prompt write itself (a closed pipe) still puts the terminal back and sends no login', async () => {
    for (const ask of ['line', 'secret'] as const) {
      const input = Object.assign(new PassThrough(), { isTTY: true, isRaw: false, setRawMode: vi.fn() });
      input.setRawMode.mockImplementation((mode: boolean) => {
        input.isRaw = mode;
        return input;
      });
      const ac = new AbortController();
      // The write that shows the prompt is what notices the closed pipe, before it returns.
      const output = new Writable({
        write(_chunk, _enc, done) {
          if (!ac.signal.aborted) ac.abort(new PromptCancelled());
          done();
        },
      });
      const prompter = terminalPrompter(input as unknown as NodeJS.ReadStream, output as unknown as NodeJS.WriteStream);
      const question = ask === 'line' ? prompter.line('Email: ', ac.signal) : prompter.secret('Password: ', ac.signal);
      const outcome = await Promise.race([
        question.then(
          () => 'answered',
          (err: unknown) => (err instanceof PromptCancelled ? 'cancelled' : String(err)),
        ),
        new Promise((r) => setTimeout(() => r('still waiting'), 500)),
      ]);
      expect(outcome, ask).toBe('cancelled');
      expect(input.setRawMode.mock.calls, ask).toEqual([[true], [false]]);
    }

    const input = Object.assign(new PassThrough(), { isTTY: true, isRaw: false, setRawMode: vi.fn() });
    input.setRawMode.mockImplementation((mode: boolean) => {
      input.isRaw = mode;
      return input;
    });
    const ac = new AbortController();
    const output = new Writable({
      write(_chunk, _enc, done) {
        if (!ac.signal.aborted) ac.abort(new PromptCancelled());
        done();
      },
    });
    const calls: string[] = [];
    const client = new ServerClient('https://sbuild.example.test', {
      fetch: async (url) => {
        calls.push(String(url));
        return new Response(null, { status: 500 });
      },
      client: 'cli',
    });
    const prompter = terminalPrompter(input as unknown as NodeJS.ReadStream, output as unknown as NodeJS.WriteStream);
    await expect(CliSession.login(client, prompter, () => T0, ac.signal)).rejects.toBeInstanceOf(PromptCancelled);
    expect(input.isRaw).toBe(false);
    expect(calls).toEqual([]);
  });

  test('login aborted during the email question restores raw mode and does not call the server', async () => {
    const input = Object.assign(new PassThrough(), { isTTY: true, isRaw: false, setRawMode: vi.fn() });
    input.setRawMode.mockImplementation((mode: boolean) => {
      input.isRaw = mode;
      return input;
    });
    const output = new PassThrough();
    const prompter = terminalPrompter(input as unknown as NodeJS.ReadStream, output as unknown as NodeJS.WriteStream);
    const calls: string[] = [];
    const client = new ServerClient('https://sbuild.example.test', {
      fetch: async (url) => {
        calls.push(String(url));
        return new Response(null, { status: 500 });
      },
      client: 'cli',
    });
    const ac = new AbortController();
    const pending = CliSession.login(client, prompter, () => T0, ac.signal);
    expect(input.isRaw).toBe(true);
    ac.abort(new PromptCancelled());
    await expect(pending).rejects.toBeInstanceOf(PromptCancelled);
    expect(input.isRaw).toBe(false);
    expect(calls).toEqual([]);
  });
});
