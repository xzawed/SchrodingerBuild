import { randomBytes, randomUUID } from 'node:crypto';
import type { LightMyRequestResponse } from 'fastify';
import { afterEach, describe, expect, test } from 'vitest';
import type { TokenPair } from '../src/auth/auth-service.js';
import { withTx } from '../src/db/pool.js';
import type { LinkPurpose } from '../src/links/link-service.js';
import { createTestApp, TEST_PASSWORD, totpCode, type TestApp, type TestUser } from './helpers/app.js';

const NEW_PASSWORD = 'a reset passphrase';
const URL_PATTERN = /^http:\/\/localhost:8080\/links\/[A-Za-z0-9_-]{43}$/;
const bearer = (token: string) => ({ authorization: `Bearer ${token}` });
const tokenOf = (url: string): string => new URL(url).pathname.split('/')[2]!;
const tokenInMail = (text: string): string => /\/links\/([A-Za-z0-9_-]{43})/.exec(text)?.[1] ?? '';
const stepOf = (body: string): string => /name="step" value="([^"]+)"/.exec(body)?.[1] ?? '';
const keyOf = (body: string): string => (/<code>([A-Z2-7 ]+)<\/code>/.exec(body)?.[1] ?? '').replaceAll(' ', '');

function wrongTotpCode(secret: string): string {
  const now = Date.now();
  const valid = new Set([-2, -1, 0, 1, 2].map((d) => totpCode(secret, now + d * 30_000)));
  for (let i = 0; ; i++) {
    const candidate = String(i).padStart(6, '0');
    if (!valid.has(candidate)) return candidate;
  }
}

type Method = 'GET' | 'POST';

describe('HTTP admin user management', () => {
  let t: TestApp | undefined;

  afterEach(async () => {
    await t?.drop();
    t = undefined;
  });

  interface Fixture {
    t: TestApp;
    admin: TestUser;
    adminToken: string;
    req(method: Method, url: string, payload?: object): Promise<LightMyRequestResponse>;
  }

  async function setup(): Promise<Fixture> {
    const app = await createTestApp();
    t = app;
    const admin = await app.createUser('admin');
    const { accessToken } = await app.loginAs(admin);
    return {
      t: app,
      admin,
      adminToken: accessToken,
      req: (method, url, payload) =>
        app.app.inject({ method, url, headers: bearer(accessToken), ...(payload && { payload }) }),
    };
  }

  const login = (app: TestApp, email: string, password: string, totp: string) =>
    app.app.inject({ method: 'POST', url: '/auth/login', payload: { email, password, totp } });
  const refresh = (app: TestApp, refreshToken: string) =>
    app.app.inject({ method: 'POST', url: '/auth/refresh', payload: { refreshToken } });
  const getLink = (app: TestApp, token: string) => app.app.inject({ method: 'GET', url: `/links/${token}` });
  const postLink = (app: TestApp, token: string, path: string, fields: Record<string, string>) =>
    app.app.inject({
      method: 'POST',
      url: `/links/${token}/${path}`,
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      payload: new URLSearchParams(fields).toString(),
    });
  const userRow = async (app: TestApp, id: string) =>
    (await app.deps.pool.query('SELECT * FROM users WHERE id = $1', [id])).rows[0];
  // A login consumes the TOTP step; tests that log in again within one 30s step reset it.
  const freshStep = (app: TestApp, id: string) =>
    app.deps.pool.query('UPDATE users SET totp_last_step = 0 WHERE id = $1', [id]);
  const liveSessions = async (app: TestApp, id: string): Promise<number> =>
    (
      await app.deps.pool.query<{ n: number }>(
        'SELECT count(*)::int AS n FROM refresh_tokens WHERE user_id = $1 AND revoked_at IS NULL',
        [id],
      )
    ).rows[0]!.n;
  const audits = async (app: TestApp, action: string) =>
    (
      await app.deps.pool.query('SELECT user_id, detail FROM audit_log WHERE action = $1 ORDER BY id', [action])
    ).rows;
  const sent = async (app: TestApp) => {
    await app.deps.mail.idle();
    return app.mail.sent;
  };
  const issue = (app: TestApp, userId: string, purpose: LinkPurpose) =>
    withTx(app.deps.pool, (c) => app.deps.links.issue(c, userId, purpose, {})).then((l) => tokenOf(l.url));

  async function lockByOtp(app: TestApp, user: TestUser): Promise<void> {
    for (let i = 0; i < 5; i++) {
      const res = await login(app, user.email, user.password, wrongTotpCode(user.totpSecret));
      expect(res.json()).toEqual({ error: 'INVALID_CREDENTIALS' });
    }
  }

  async function reset(f: Fixture, userId: string, kind: 'totp' | 'password') {
    const res = await f.req('POST', `/admin/users/${userId}/${kind}/reset`);
    expect(res.statusCode, res.body).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    const body = res.json<{ url: string; expiresAt: string }>();
    expect(Object.keys(body).sort()).toEqual(['expiresAt', 'url']);
    expect(body.url).toMatch(URL_PATTERN);
    expect(Date.parse(body.expiresAt)).toBeGreaterThan(Date.now() + 23.9 * 3_600_000);
    return { ...body, token: tokenOf(body.url) };
  }

  test('totp reset invalidates the old OTP and sessions immediately', async () => {
    const f = await setup();
    const dev = await f.t.createUser('developer');
    const session = await f.t.loginAs(dev);
    const unlockToken = await issue(f.t, dev.id, 'unlock');
    await f.t.deps.pool.query('UPDATE users SET failed_password_count = 7, failed_totp_count = 3 WHERE id = $1', [dev.id]);

    const { token } = await reset(f, dev.id, 'totp');

    expect(await userRow(f.t, dev.id)).toMatchObject({
      password_hash: expect.any(String),
      totp_secret_enc: null,
      failed_password_count: 0,
      failed_totp_count: 0,
      locked_at: null,
      unlock_until: null,
    });
    expect((await refresh(f.t, session.refreshToken)).statusCode).toBe(401);
    expect(await liveSessions(f.t, dev.id)).toBe(0);
    await freshStep(f.t, dev.id);
    const old = await login(f.t, dev.email, TEST_PASSWORD, totpCode(dev.totpSecret));
    expect(old.statusCode).toBe(401);
    expect(old.json()).toEqual({ error: 'INVALID_CREDENTIALS' });
    expect((await getLink(f.t, unlockToken)).statusCode).toBe(404);

    expect(await audits(f.t, 'credential.reset')).toEqual([
      { user_id: f.admin.id, detail: { kind: 'totp', targetUserId: dev.id } },
    ]);
    expect(await audits(f.t, 'session.revoke')).toEqual([
      { user_id: f.admin.id, detail: { targetUserId: dev.id, revoked: 1, reason: 'credential_reset' } },
    ]);
    expect(await audits(f.t, 'link.invalidate')).toEqual([
      { user_id: f.admin.id, detail: { purpose: 'unlock', reason: 'superseded', targetUserId: dev.id } },
    ]);
    expect((await audits(f.t, 'link.issue')).at(-1)).toEqual({
      user_id: f.admin.id,
      detail: { purpose: 'totp_reset', targetUserId: dev.id },
    });
    const { rows } = await f.t.deps.pool.query<{ raw: string }>('SELECT detail::text AS raw FROM audit_log');
    for (const r of rows) expect(r.raw).not.toContain(token);

    const qr = await postLink(f.t, token, 'totp/verify', { password: TEST_PASSWORD });
    expect(qr.statusCode, qr.body).toBe(200);
    const key = keyOf(qr.body);
    const done = await postLink(f.t, token, 'totp/complete', { step: stepOf(qr.body), code: totpCode(key) });
    expect(done.statusCode, done.body).toBe(200);
    await freshStep(f.t, dev.id);
    expect((await login(f.t, dev.email, TEST_PASSWORD, totpCode(dev.totpSecret))).statusCode).toBe(401);
    await freshStep(f.t, dev.id);
    expect((await login(f.t, dev.email, TEST_PASSWORD, totpCode(key))).statusCode).toBe(200);
  });

  test('password reset invalidates the old password and sessions immediately', async () => {
    const f = await setup();
    const dev = await f.t.createUser('developer');
    const sessions = [await f.t.loginAs(dev), await f.t.loginAs(dev)];

    const { token } = await reset(f, dev.id, 'password');

    expect(await userRow(f.t, dev.id)).toMatchObject({ password_hash: null, totp_secret_enc: expect.any(Buffer) });
    for (const s of sessions) expect((await refresh(f.t, s.refreshToken)).statusCode).toBe(401);
    expect(await liveSessions(f.t, dev.id)).toBe(0);
    await freshStep(f.t, dev.id);
    const old = await login(f.t, dev.email, TEST_PASSWORD, totpCode(dev.totpSecret));
    expect(old.statusCode).toBe(401);
    expect(old.json()).toEqual({ error: 'INVALID_CREDENTIALS' });
    expect(await audits(f.t, 'credential.reset')).toEqual([
      { user_id: f.admin.id, detail: { kind: 'password', targetUserId: dev.id } },
    ]);
    expect(await audits(f.t, 'session.revoke')).toEqual([
      { user_id: f.admin.id, detail: { targetUserId: dev.id, revoked: 2, reason: 'credential_reset' } },
    ]);

    await freshStep(f.t, dev.id);
    const form = await postLink(f.t, token, 'password/verify', { code: totpCode(dev.totpSecret) });
    expect(form.statusCode, form.body).toBe(200);
    const done = await postLink(f.t, token, 'password/complete', {
      step: stepOf(form.body),
      password: NEW_PASSWORD,
      confirm: NEW_PASSWORD,
    });
    expect(done.statusCode, done.body).toBe(200);
    await freshStep(f.t, dev.id);
    expect((await login(f.t, dev.email, TEST_PASSWORD, totpCode(dev.totpSecret))).statusCode).toBe(401);
    await freshStep(f.t, dev.id);
    expect((await login(f.t, dev.email, NEW_PASSWORD, totpCode(dev.totpSecret))).statusCode).toBe(200);
  });

  test('a reset supersedes the previous link of the same kind and is allowed on oneself', async () => {
    const f = await setup();
    const dev = await f.t.createUser('developer');
    const first = await reset(f, dev.id, 'totp');
    const second = await reset(f, dev.id, 'totp');
    expect((await getLink(f.t, first.token)).statusCode).toBe(404);
    expect((await getLink(f.t, second.token)).statusCode).toBe(200);
    expect(await audits(f.t, 'link.invalidate')).toEqual([
      { user_id: f.admin.id, detail: { purpose: 'totp_reset', reason: 'superseded', targetUserId: dev.id } },
    ]);

    const self = await reset(f, f.admin.id, 'password');
    const me = await f.req('GET', '/admin/users');
    expect(me.statusCode).toBe(200);
    expect(me.json()).toContainEqual(expect.objectContaining({ id: f.admin.id, state: 'pending' }));
    expect(await liveSessions(f.t, f.admin.id)).toBe(0);
    expect((await getLink(f.t, self.token)).statusCode).toBe(200);
  });

  test('a reset refuses unknown and disabled users, and users missing the other credential', async () => {
    const f = await setup();
    for (const kind of ['totp', 'password']) {
      const unknown = await f.req('POST', `/admin/users/${randomUUID()}/${kind}/reset`);
      expect(unknown.statusCode).toBe(404);
      expect(unknown.json()).toEqual({ error: 'NOT_FOUND' });
    }

    const disabled = await f.t.createUser('developer');
    expect((await f.req('POST', `/admin/users/${disabled.id}/disable`)).statusCode).toBe(200);
    for (const kind of ['totp', 'password']) {
      const res = await f.req('POST', `/admin/users/${disabled.id}/${kind}/reset`);
      expect(res.statusCode).toBe(409);
      expect(res.json()).toEqual({ error: 'USER_DISABLED' });
    }
    expect(await userRow(f.t, disabled.id)).toMatchObject({
      password_hash: expect.any(String),
      totp_secret_enc: expect.any(Buffer),
    });

    const invited = await f.req('POST', '/admin/users', { email: 'pending@test.local', role: 'developer' });
    const pendingId = invited.json<{ id: string }>().id;
    const dev = await f.t.createUser('developer');
    const outstanding = await reset(f, dev.id, 'password');
    const cases = [
      { id: pendingId, kind: 'totp' },
      { id: pendingId, kind: 'password' },
      { id: dev.id, kind: 'totp' },
    ];
    for (const c of cases) {
      const res = await f.req('POST', `/admin/users/${c.id}/${c.kind}/reset`);
      expect(res.statusCode, `${c.id} ${c.kind}`).toBe(409);
      expect(res.json()).toEqual({ error: 'USE_REINVITE' });
    }
    expect(await userRow(f.t, dev.id)).toMatchObject({ password_hash: null, totp_secret_enc: expect.any(Buffer) });
    expect((await getLink(f.t, outstanding.token)).statusCode).toBe(200);
    expect(await audits(f.t, 'credential.reset')).toEqual([
      { user_id: f.admin.id, detail: { kind: 'password', targetUserId: dev.id } },
    ]);
  });

  // Waits until a backend running a statement that contains `fragment` is blocked on a lock.
  async function waitForLockWait(app: TestApp, fragment: string): Promise<void> {
    for (let i = 0; ; i++) {
      const { rows } = await app.deps.pool.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM pg_stat_activity
          WHERE datname = current_database() AND wait_event_type = 'Lock' AND position($1 in query) > 0`,
        [fragment],
      );
      if (rows[0]!.n > 0) return;
      if (i > 500) throw new Error(`no backend waited on a lock running: ${fragment}`);
      await new Promise((r) => setTimeout(r, 10));
    }
  }

  test('a login that verified the old credentials before a reset committed gets no session', async () => {
    const f = await setup();
    const { pool } = f.t.deps;
    for (const kind of ['totp', 'password'] as const) {
      const dev = await f.t.createUser('developer');
      // Parks the reset after its users-row UPDATE (it next takes this user's sessions lock).
      const hold = await pool.connect();
      let resetting: Promise<LightMyRequestResponse> | undefined;
      let loggingIn: Promise<LightMyRequestResponse> | undefined;
      try {
        await hold.query('BEGIN');
        await hold.query(`SELECT pg_advisory_xact_lock(hashtextextended('refresh-user:' || $1, 0))`, [dev.id]);
        resetting = f.req('POST', `/admin/users/${dev.id}/${kind}/reset`);
        await waitForLockWait(f.t, 'pg_advisory_xact_lock');
        // The login reads and verifies the committed (old) credentials, then blocks on the users row.
        loggingIn = login(f.t, dev.email, TEST_PASSWORD, totpCode(dev.totpSecret));
        await waitForLockWait(f.t, 'SET totp_last_step = $2');
        await hold.query('COMMIT');
      } finally {
        hold.release();
      }
      const [reset, loggedIn] = await Promise.all([resetting!, loggingIn!]);
      expect(reset.statusCode, kind).toBe(200);
      expect(loggedIn.statusCode, kind).toBe(401);
      expect(loggedIn.json()).toEqual({ error: 'INVALID_CREDENTIALS' });
      const { rows } = await pool.query('SELECT count(*)::int AS n FROM refresh_tokens WHERE user_id = $1', [dev.id]);
      expect(rows[0].n, kind).toBe(0);
    }
  });

  test('enable restores a disabled user; memberships still grant current keys', async () => {
    const f = await setup();
    const dev = await f.t.createUser('developer');
    const { projectService } = f.t.deps;
    const projectId = await projectService.create('enable-project');
    await projectService.addMember(projectId, dev.id);
    expect((await f.req('POST', `/admin/users/${dev.id}/disable`)).statusCode).toBe(200);
    await freshStep(f.t, dev.id);
    expect((await login(f.t, dev.email, TEST_PASSWORD, totpCode(dev.totpSecret))).statusCode).toBe(401);

    const res = await f.req('POST', `/admin/users/${dev.id}/enable`);
    expect(res.statusCode).toBe(204);
    expect(res.body).toBe('');
    expect(await userRow(f.t, dev.id)).toMatchObject({ disabled_at: null, password_hash: expect.any(String) });
    await freshStep(f.t, dev.id);
    const ok = await login(f.t, dev.email, TEST_PASSWORD, totpCode(dev.totpSecret));
    expect(ok.statusCode).toBe(200);
    const key = await f.t.app.inject({
      method: 'GET',
      url: `/projects/${projectId}/keys/active`,
      headers: bearer(ok.json<TokenPair>().accessToken),
    });
    expect(key.statusCode).toBe(200);
    expect(key.json().version).toBe(2);

    const again = await f.req('POST', `/admin/users/${dev.id}/enable`);
    expect(again.statusCode).toBe(204);
    expect(await audits(f.t, 'user.enable')).toEqual([{ user_id: f.admin.id, detail: { targetUserId: dev.id } }]);
    const unknown = await f.req('POST', `/admin/users/${randomUUID()}/enable`);
    expect(unknown.statusCode).toBe(404);
    expect(unknown.json()).toEqual({ error: 'NOT_FOUND' });
  });

  test('admin unlock clears the lock and voids outstanding unlock links', async () => {
    const f = await setup();
    const dev = await f.t.createUser('developer');
    await lockByOtp(f.t, dev);
    const mails = await sent(f.t);
    expect(mails).toHaveLength(1);
    const unlockToken = tokenInMail(mails[0]!.text);
    expect((await getLink(f.t, unlockToken)).statusCode).toBe(200);

    const res = await f.req('POST', `/admin/users/${dev.id}/unlock`);
    expect(res.statusCode).toBe(204);
    expect(res.body).toBe('');
    expect(await userRow(f.t, dev.id)).toMatchObject({
      failed_password_count: 0,
      failed_totp_count: 0,
      locked_at: null,
      unlock_until: null,
    });
    expect((await getLink(f.t, unlockToken)).statusCode).toBe(404);
    expect(await audits(f.t, 'account.unlock')).toEqual([
      { user_id: f.admin.id, detail: { via: 'admin', targetUserId: dev.id } },
    ]);
    expect(await audits(f.t, 'link.invalidate')).toEqual([
      { user_id: f.admin.id, detail: { purpose: 'unlock', reason: 'superseded', targetUserId: dev.id } },
    ]);
    await freshStep(f.t, dev.id);
    expect((await login(f.t, dev.email, TEST_PASSWORD, totpCode(dev.totpSecret))).statusCode).toBe(200);

    // Not locked: four failures go back to zero, still 204.
    for (let i = 0; i < 4; i++) await login(f.t, dev.email, TEST_PASSWORD, wrongTotpCode(dev.totpSecret));
    expect(await userRow(f.t, dev.id)).toMatchObject({ failed_totp_count: 4, locked_at: null });
    expect((await f.req('POST', `/admin/users/${dev.id}/unlock`)).statusCode).toBe(204);
    expect(await userRow(f.t, dev.id)).toMatchObject({ failed_totp_count: 0, locked_at: null });

    const unknown = await f.req('POST', `/admin/users/${randomUUID()}/unlock`);
    expect(unknown.statusCode).toBe(404);
    expect(unknown.json()).toEqual({ error: 'NOT_FOUND' });
    expect((await f.req('POST', `/admin/users/${dev.id}/disable`)).statusCode).toBe(200);
    const disabled = await f.req('POST', `/admin/users/${dev.id}/unlock`);
    expect(disabled.statusCode).toBe(409);
    expect(disabled.json()).toEqual({ error: 'USER_DISABLED' });
  });

  test('disable voids all outstanding links', async () => {
    const f = await setup();
    const dev = await f.t.createUser('developer');
    const purposes: LinkPurpose[] = ['unlock', 'totp_reset', 'password_reset', 'invite'];
    const tokens: string[] = [];
    for (const purpose of purposes) tokens.push(await issue(f.t, dev.id, purpose));

    expect((await f.req('POST', `/admin/users/${dev.id}/disable`)).statusCode).toBe(200);
    const { rows } = await f.t.deps.pool.query(
      'SELECT count(*)::int AS n FROM account_links WHERE user_id = $1 AND invalidated_at IS NULL',
      [dev.id],
    );
    expect(rows[0].n).toBe(0);
    const invalidations = await f.t.deps.pool.query(
      `SELECT user_id, detail FROM audit_log WHERE action = 'link.invalidate' ORDER BY detail->>'purpose'`,
    );
    expect(invalidations.rows).toEqual(
      [...purposes].sort().map((purpose) => ({
        user_id: f.admin.id,
        detail: { purpose, reason: 'disabled', targetUserId: dev.id },
      })),
    );

    // Re-enabling does not bring the links back.
    expect((await f.req('POST', `/admin/users/${dev.id}/enable`)).statusCode).toBe(204);
    const invalid = await getLink(f.t, randomBytes(32).toString('base64url'));
    for (const token of tokens) {
      const page = await getLink(f.t, token);
      expect(page.statusCode).toBe(404);
      expect(page.body).toBe(invalid.body);
    }
    expect(await sent(f.t)).toEqual([]);
  });

  test('GET /admin/users reports states', async () => {
    const f = await setup();
    const invited = await f.req('POST', '/admin/users', { email: 'pending@test.local', role: 'developer' });
    const pendingId = invited.json<{ id: string }>().id;
    const locked = await f.t.createUser('developer', 'locked@test.local');
    await lockByOtp(f.t, locked);
    const disabled = await f.t.createUser('developer', 'disabled@test.local');
    expect((await f.req('POST', `/admin/users/${disabled.id}/disable`)).statusCode).toBe(200);
    const windowed = await f.t.createUser('developer', 'window@test.local');
    await f.t.deps.pool.query(
      `UPDATE users SET locked_at = now(), unlock_until = now() + interval '10 minutes' WHERE id = $1`,
      [windowed.id],
    );

    const res = await f.req('GET', '/admin/users');
    expect(res.statusCode).toBe(200);
    const byId = new Map(res.json<Array<{ id: string }>>().map((u) => [u.id, u]));
    expect(byId.size).toBe(5);
    expect(byId.get(f.admin.id)).toMatchObject({ state: 'active', lockedAt: null, disabledAt: null });
    expect(byId.get(pendingId)).toMatchObject({ state: 'pending', lockedAt: null });
    expect(byId.get(locked.id)).toMatchObject({ state: 'locked', lockedAt: expect.any(String) });
    expect(byId.get(disabled.id)).toMatchObject({ state: 'disabled', disabledAt: expect.any(String) });
    expect(byId.get(windowed.id)).toMatchObject({ state: 'active', lockedAt: expect.any(String) });
  });

  test('GET /admin/projects and members list everything, unknown project 404', async () => {
    const f = await setup();
    const { projectService } = f.t.deps;
    const active = await f.t.createUser('developer', 'a-active@test.local');
    const locked = await f.t.createUser('developer', 'b-locked@test.local');
    await lockByOtp(f.t, locked);
    const invited = await f.req('POST', '/admin/users', { email: 'c-pending@test.local', role: 'developer' });
    const pendingId = invited.json<{ id: string }>().id;
    const disabled = await f.t.createUser('developer', 'd-disabled@test.local');

    const beta = await projectService.create('beta');
    const alpha = await projectService.create('alpha');
    for (const id of [active.id, locked.id, pendingId, disabled.id]) await projectService.addMember(beta, id);
    expect((await f.req('POST', `/admin/users/${disabled.id}/disable`)).statusCode).toBe(200);

    const projects = await f.req('GET', '/admin/projects');
    expect(projects.statusCode).toBe(200);
    expect(projects.json()).toEqual([
      { id: alpha, name: 'alpha', activeVersion: 1, rekeyRequired: false, memberCount: 0 },
      { id: beta, name: 'beta', activeVersion: 2, rekeyRequired: true, memberCount: 4 },
    ]);

    const members = await f.req('GET', `/admin/projects/${beta}/members`);
    expect(members.statusCode).toBe(200);
    expect(members.json()).toEqual([
      { userId: active.id, email: 'a-active@test.local', state: 'active' },
      { userId: locked.id, email: 'b-locked@test.local', state: 'locked' },
      { userId: pendingId, email: 'c-pending@test.local', state: 'pending' },
      { userId: disabled.id, email: 'd-disabled@test.local', state: 'disabled' },
    ]);
    expect((await f.req('GET', `/admin/projects/${alpha}/members`)).json()).toEqual([]);
    const upper = await f.req('GET', `/admin/projects/${beta.toUpperCase()}/members`);
    expect(upper.json()).toHaveLength(4);

    const unknown = await f.req('GET', `/admin/projects/${randomUUID()}/members`);
    expect(unknown.statusCode).toBe(404);
    expect(unknown.json()).toEqual({ error: 'NOT_FOUND' });
  });

  test('every new admin route is 403 for developers and validates path params', async () => {
    const f = await setup();
    const dev = await f.t.createUser('developer');
    const { accessToken } = await f.t.loginAs(dev);
    const projectId = await f.t.deps.projectService.create('guarded');
    const routes: Array<{ method: Method; url: string }> = [
      { method: 'POST', url: `/admin/users/${f.admin.id}/totp/reset` },
      { method: 'POST', url: `/admin/users/${f.admin.id}/password/reset` },
      { method: 'POST', url: `/admin/users/${dev.id}/totp/reset` },
      { method: 'POST', url: `/admin/users/${f.admin.id}/enable` },
      { method: 'POST', url: `/admin/users/${f.admin.id}/unlock` },
      { method: 'GET', url: '/admin/projects' },
      { method: 'GET', url: `/admin/projects/${projectId}/members` },
    ];
    for (const r of routes) {
      const res = await f.t.app.inject({ ...r, headers: bearer(accessToken) });
      expect(res.statusCode, `${r.method} ${r.url}`).toBe(403);
      expect(res.json()).toEqual({ error: 'FORBIDDEN' });
      expect((await f.t.app.inject(r)).statusCode, `${r.method} ${r.url}`).toBe(401);
    }

    const malformed: Array<{ method: Method; url: string }> = [
      { method: 'POST', url: '/admin/users/not-a-uuid/totp/reset' },
      { method: 'POST', url: '/admin/users/not-a-uuid/password/reset' },
      { method: 'POST', url: "/admin/users/1'%3B--/enable" },
      { method: 'POST', url: '/admin/users/nope/unlock' },
      { method: 'GET', url: '/admin/projects/nope/members' },
    ];
    for (const r of malformed) {
      const res = await f.req(r.method, r.url);
      expect(res.statusCode, `${r.method} ${r.url}`).toBe(400);
      expect(res.json().error).toBe('BAD_REQUEST');
    }

    const { rows } = await f.t.deps.pool.query(
      `SELECT (SELECT count(*)::int FROM account_links) AS links,
              (SELECT count(*)::int FROM users WHERE password_hash IS NULL OR totp_secret_enc IS NULL) AS pending,
              (SELECT count(*)::int FROM audit_log
                WHERE action IN ('credential.reset', 'user.enable', 'account.unlock')) AS audits`,
    );
    expect(rows[0]).toEqual({ links: 0, pending: 0, audits: 0 });
  });
});
