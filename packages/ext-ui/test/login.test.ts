import type * as vscode from 'vscode';
import { ServerClient } from '@sbuild/edit-client';
import { describe, expect, it } from 'vitest';
import { confirmServer, confirmServerText, endStoredSession, loginBox, obtainToken, type LoginContext } from '../src/login.js';
import { BUTTONS } from '../src/prompt-ids.js';
import { TokenStore } from '../src/secrets.js';
import { WindowState } from '../src/state-batch.js';
import { editSessionSecretKey, serverConfirmedKey } from '../src/state-keys.js';

const PROJECT = '0123abcd-4567-89ab-cdef-0123456789ab';
const OTHER_PROJECT = 'fedcba98-7654-4321-8fed-cba987654321';
const CLONE = '01234567-89ab-4cde-8f01-23456789abcd';
const SERVER = 'https://sbuild.example';
const OTHER_SERVER = 'https://other.example';
const KEY = editSessionSecretKey(PROJECT, CLONE);
const PROCEED = BUTTONS.serverConfirm.proceed;

interface Asked {
  id: string;
  title?: string;
  prompt?: string;
  message?: string;
  options?: vscode.MessageOptions;
}

/** A profile: its global state, its stored tokens and the answers of its user. */
function profile(p: { state?: Record<string, unknown>; secrets?: Record<string, string>; answers?: Record<string, string | undefined> } = {}) {
  const state = new Map(Object.entries(p.state ?? {}));
  const secrets = new Map(Object.entries(p.secrets ?? {}));
  const asked: Asked[] = [];
  const answers: Record<string, string | undefined> = { email: ' dev@test.local ', password: 'pw', otp: ' 123456 ', serverConfirm: PROCEED, ...p.answers };
  const memento = {
    get: (key: string) => state.get(key),
    update: async (key: string, value: unknown) => void (value === undefined ? state.delete(key) : state.set(key, value)),
  };
  const ctx = {
    ext: { globalState: memento },
    state: new WindowState(memento),
    tokens: new TokenStore({
      get: async (key: string) => secrets.get(key),
      store: async (key: string, value: string) => void secrets.set(key, value),
      delete: async (key: string) => void secrets.delete(key),
    } as unknown as vscode.SecretStorage),
    prompts: {
      input: async (id: string, options: vscode.InputBoxOptions) => {
        asked.push({ id, title: options.title, prompt: options.prompt });
        return answers[id];
      },
      message: async (id: string, _severity: string, message: string, options: vscode.MessageOptions | undefined) => {
        asked.push({ id, message, options });
        return answers[id];
      },
    },
  } as unknown as LoginContext;
  return { ctx, state, secrets, asked, ids: () => asked.map((a) => a.id) };
}

/** A server that records every request; `endStatus` and `heartbeatStatus` answer for a stored token. */
function server(p: { base?: string; heartbeatStatus?: number; endStatus?: number; down?: boolean } = {}) {
  const calls: Array<{ call: string; bearer: string | null; body: string }> = [];
  const reply = (status: number, value?: unknown) => new Response(value === undefined ? null : JSON.stringify(value), { status });
  const later = new Date(Date.now() + 3_600_000).toISOString();
  const key = Buffer.alloc(32, 7).toString('base64');
  const fake = (async (input: string, init?: RequestInit) => {
    const call = `${init?.method ?? 'GET'} ${input}`;
    calls.push({ call, bearer: new Headers(init?.headers).get('authorization'), body: typeof init?.body === 'string' ? init.body : '' });
    if (p.down === true) throw new TypeError('fetch failed');
    const path = new URL(input).pathname;
    if (path === '/auth/login') return reply(200, { accessToken: 'a1', accessExpiresAt: later, refreshToken: 'r1', refreshExpiresAt: later });
    if (path === '/auth/logout') return reply(204);
    if (path === `/projects/${PROJECT}/edit-sessions`) {
      return reply(201, { token: 'tok-new', expiresAt: later, expiresInSec: 3600, dek: { version: 1, key }, nameKey: key });
    }
    if (path === '/edit-sessions/current/heartbeat') {
      if (p.heartbeatStatus !== undefined) return reply(p.heartbeatStatus, { error: p.heartbeatStatus === 401 ? 'EDIT_SESSION_EXPIRED' : 'INTERNAL' });
      return reply(200, { expiresAt: later, expiresInSec: 3600, activeVersion: 1, rekeyRequired: false });
    }
    if (path === '/edit-sessions/current') return p.endStatus === undefined ? reply(204) : reply(p.endStatus, { error: 'EDIT_SESSION_REVOKED' });
    return reply(404, { error: 'NOT_FOUND' });
  }) as typeof fetch;
  return { calls, client: new ServerClient(p.base ?? SERVER, { fetch: fake }), sent: () => JSON.stringify(calls) };
}

const stored = (origin: string, token = 'tok-old') => ({ [KEY]: JSON.stringify({ origin, token }) });

describe('loginBox', () => {
  it('names the host in the title and in the prompt of each box', () => {
    expect(loginBox(1, '이메일', 'https://sbuild.example')).toEqual({ title: 'SchrodingerBuild 로그인 (1/3): sbuild.example', prompt: '이메일 (서버 sbuild.example)' });
    expect(loginBox(3, 'OTP 6자리', 'http://127.0.0.1:8080/base').title).toBe('SchrodingerBuild 로그인 (3/3): 127.0.0.1:8080');
  });

  it('writes a name with other letters in its ASCII form', () => {
    // The first letter is a Cyrillic one.
    const box = loginBox(2, '비밀번호', ServerClient.normalizeBaseUrl('https://\u0455build.example'));
    expect(box.title).toContain('xn--');
    expect(box.prompt).toContain('xn--');
    expect(box.title + box.prompt).not.toContain('\u0455');
  });
});

describe('confirmServer', () => {
  it('asks once per project and address, with both on screen, and remembers only them', async () => {
    const p = profile();
    expect(await confirmServer(p.ctx, `${SERVER}/base`, PROJECT)).toBe(true);
    expect(await confirmServer(p.ctx, SERVER, PROJECT)).toBe(true);
    expect(p.ids()).toEqual(['serverConfirm']);
    expect(p.asked[0].options?.modal).toBe(true);
    const text = `${p.asked[0].message}\n${p.asked[0].options?.detail}`;
    expect(text).toContain(SERVER);
    expect(text).toContain(PROJECT);
    expect([...p.state]).toEqual([[serverConfirmedKey(PROJECT, SERVER), true]]);

    await confirmServer(p.ctx, SERVER, OTHER_PROJECT);
    await confirmServer(p.ctx, 'https://sbuild.example:8443', PROJECT);
    expect(p.ids()).toHaveLength(3);
  });

  it('a stop writes nothing, and the next start asks again', async () => {
    for (const answer of [undefined, 'Cancel']) {
      const p = profile({ answers: { serverConfirm: answer } });
      expect(await confirmServer(p.ctx, SERVER, PROJECT)).toBe(false);
      expect(p.state.size).toBe(0);
      expect(await confirmServer(p.ctx, SERVER, PROJECT)).toBe(false);
      expect(p.ids()).toHaveLength(2);
    }
  });

  it('an address the user typed is remembered without a question', async () => {
    const p = profile();
    expect(await confirmServer(p.ctx, SERVER, PROJECT, { typed: true })).toBe(true);
    expect(p.ids()).toEqual([]);
    expect(await confirmServer(p.ctx, SERVER, PROJECT)).toBe(true);
    expect(p.ids()).toEqual([]);
  });

  it('a record that cannot be stored does not stop the login', async () => {
    const p = profile();
    p.ctx.state.write = () => Promise.reject(new Error('disk'));
    expect(await confirmServer(p.ctx, SERVER, PROJECT)).toBe(true);
  });

  it('any other value under the key is no confirmation', async () => {
    const p = profile({ state: { [serverConfirmedKey(PROJECT, SERVER)]: 'yes' } });
    await confirmServer(p.ctx, SERVER, PROJECT);
    expect(p.ids()).toEqual(['serverConfirm']);
  });

  it('the text says what is sent', () => {
    expect(confirmServerText(SERVER, PROJECT).detail).toMatch(/이메일, 비밀번호, OTP/);
  });
});

describe('obtainToken', () => {
  it('uses the stored token of this server without a question or a login', async () => {
    const p = profile({ secrets: stored(SERVER) });
    const s = server();
    expect(await obtainToken(p.ctx, s.client, PROJECT, CLONE)).toBe('tok-old');
    expect(p.asked).toEqual([]);
    expect(s.calls.map((c) => c.call)).toEqual([`POST ${SERVER}/edit-sessions/current/heartbeat`]);
  });

  it('never sends the token of another server, removes it and logs in', async () => {
    const p = profile({ secrets: stored(OTHER_SERVER), state: { [serverConfirmedKey(PROJECT, SERVER)]: true } });
    const s = server();
    expect(await obtainToken(p.ctx, s.client, PROJECT, CLONE)).toBe('tok-new');
    expect(p.ids()).toEqual(['email', 'password', 'otp']);
    expect(s.sent()).not.toContain('tok-old');
    expect(JSON.parse(p.secrets.get(KEY)!)).toEqual({ origin: SERVER, token: 'tok-new' });
  });

  it('a value stored without its server is not sent either; the login that is cancelled leaves nothing stored', async () => {
    const p = profile({ secrets: { [KEY]: 'tok-old' }, state: { [serverConfirmedKey(PROJECT, SERVER)]: true }, answers: { email: undefined } });
    const s = server();
    expect(await obtainToken(p.ctx, s.client, PROJECT, CLONE)).toBeUndefined();
    expect(s.calls).toEqual([]);
    expect(p.secrets.size).toBe(0);
  });

  it('names the host in all three boxes', async () => {
    const p = profile({ state: { [serverConfirmedKey(PROJECT, SERVER)]: true } });
    await obtainToken(p.ctx, server().client, PROJECT, CLONE);
    expect(p.asked.map((a) => a.title)).toEqual([1, 2, 3].map((n) => `SchrodingerBuild 로그인 (${n}/3): sbuild.example`));
    expect(p.asked.every((a) => a.prompt?.includes('sbuild.example'))).toBe(true);
  });

  it('asks about an address this profile has not confirmed before the first box; a stop sends nothing and keeps the token', async () => {
    const p = profile({ secrets: stored(OTHER_SERVER), answers: { serverConfirm: undefined } });
    const s = server();
    expect(await obtainToken(p.ctx, s.client, PROJECT, CLONE)).toBeUndefined();
    expect(p.ids()).toEqual(['serverConfirm']);
    expect(s.calls).toEqual([]);
    expect(p.secrets.get(KEY)).toBe(stored(OTHER_SERVER)[KEY]);
    expect(p.state.size).toBe(0);
  });

  it('does not ask a second time in a start that has asked, also when the answer could not be stored', async () => {
    const p = profile();
    expect(await obtainToken(p.ctx, server().client, PROJECT, CLONE, { confirmed: true })).toBe('tok-new');
    expect(p.ids()).toEqual(['email', 'password', 'otp']);
  });

  it('logs in again after the server refused the stored token, but not when it did not answer', async () => {
    const refused = profile({ secrets: stored(SERVER) });
    expect(await obtainToken(refused.ctx, server({ heartbeatStatus: 401 }).client, PROJECT, CLONE)).toBe('tok-new');
    expect(refused.ids()).toEqual(['serverConfirm', 'email', 'password', 'otp']);

    for (const s of [server({ down: true }), server({ heartbeatStatus: 500 })]) {
      const p = profile({ secrets: stored(SERVER) });
      expect(await obtainToken(p.ctx, s.client, PROJECT, CLONE)).toBeUndefined();
      expect(p.ids()).toEqual(['tokenCheckFailed']);
      expect(p.secrets.get(KEY)).toBe(stored(SERVER)[KEY]);
    }
  });
});

describe('endStoredSession', () => {
  const end = (p: ReturnType<typeof profile>, client: ServerClient | undefined) => endStoredSession(p.ctx.tokens, PROJECT, CLONE, client);

  it('ends the session at the server and deletes the token', async () => {
    const p = profile({ secrets: stored(SERVER) });
    const s = server();
    expect(await end(p, s.client)).toBe('ended');
    expect(s.calls).toEqual([{ call: `DELETE ${SERVER}/edit-sessions/current`, bearer: 'Bearer tok-old', body: '' }]);
    expect(p.secrets.size).toBe(0);
  });

  it('a 401 means that the session was over already', async () => {
    const p = profile({ secrets: stored(SERVER) });
    expect(await end(p, server({ endStatus: 401 }).client)).toBe('ended');
    expect(p.secrets.size).toBe(0);
  });

  it('says so when the server did not end it, and deletes the token all the same', async () => {
    for (const client of [server({ down: true }).client, server({ endStatus: 500 }).client, server({ endStatus: 429 }).client, undefined]) {
      const p = profile({ secrets: stored(SERVER) });
      expect(await end(p, client)).toBe('left');
      expect(p.secrets.size).toBe(0);
    }
  });

  it('a token of another server, or of no known one, is deleted and not sent', async () => {
    for (const secrets of [stored(OTHER_SERVER), { [KEY]: 'tok-old' }]) {
      const p = profile({ secrets });
      const s = server();
      expect(await end(p, s.client)).toBe('left');
      expect(s.calls).toEqual([]);
      expect(p.secrets.size).toBe(0);
    }
  });

  it('nothing stored, nothing sent', async () => {
    const s = server();
    expect(await end(profile(), s.client)).toBe('none');
    expect(s.calls).toEqual([]);
  });
});
