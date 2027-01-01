import { randomBytes, randomUUID } from 'node:crypto';
import { afterEach, describe, expect, test, vi } from 'vitest';
import type { Config } from '../src/config.js';
import type { BuildAppOptions } from '../src/http/app.js';
import { createTestApp, type TestApp, type TestUser } from './helpers/app.js';

const bearer = (token: string) => ({ authorization: `Bearer ${token}` });

interface IssuedSession {
  token: string;
  expiresAt: string;
  expiresInSec: number;
  dek: { version: number; key: string };
  nameKey: string;
}

describe('HTTP edit sessions', () => {
  let t: TestApp | undefined;

  afterEach(async () => {
    await t?.drop();
    t = undefined;
  });

  interface Fixture {
    t: TestApp;
    projectId: string;
    member: TestUser;
    memberToken: string;
    adminToken: string;
  }

  async function setup(
    opts: { config?: Partial<Config>; logger?: BuildAppOptions['logger'] } = {},
  ): Promise<Fixture> {
    t = await createTestApp(opts);
    const member = await t.createUser('developer');
    const projectId = await t.deps.projectService.create(`p-${randomBytes(4).toString('hex')}`);
    await t.deps.projectService.addMember(projectId, member.id);
    const { accessToken } = await t.loginAs(member);
    const admin = await t.loginAs(await t.createUser('admin'));
    return { t, projectId, member, memberToken: accessToken, adminToken: admin.accessToken };
  }

  const issueRaw = (f: Fixture, accessToken: string, cloneId: string = randomUUID()) =>
    f.t.app.inject({
      method: 'POST',
      url: `/projects/${f.projectId}/edit-sessions`,
      headers: bearer(accessToken),
      payload: { cloneId },
    });

  async function issue(f: Fixture, accessToken = f.memberToken, cloneId?: string): Promise<IssuedSession> {
    const res = await issueRaw(f, accessToken, cloneId);
    expect(res.statusCode, res.body).toBe(201);
    return res.json<IssuedSession>();
  }

  const heartbeat = (f: Fixture, token: string) =>
    f.t.app.inject({ method: 'POST', url: '/edit-sessions/current/heartbeat', headers: bearer(token) });

  const admin = (f: Fixture, method: 'POST' | 'DELETE', url: string, payload?: object) =>
    f.t.app.inject({ method, url, headers: bearer(f.adminToken), ...(payload && { payload }) });

  test('member issues an edit session with keys and no-store', async () => {
    const f = await setup();
    const res = await issueRaw(f, f.memberToken);
    expect(res.statusCode).toBe(201);
    expect(res.headers['cache-control']).toBe('no-store');
    const body = res.json<IssuedSession>();
    expect(Object.keys(body).sort()).toEqual(['dek', 'expiresAt', 'expiresInSec', 'nameKey', 'token']);
    expect(body.token).toHaveLength(43);
    expect(body.dek.version).toBe(1);
    expect(Buffer.from(body.dek.key, 'base64')).toHaveLength(32);
    expect(Buffer.from(body.nameKey, 'base64')).toHaveLength(32);
    expect(body.nameKey).toBe((await f.t.deps.keyService.getNameKey(f.projectId)).toString('base64'));
    expect(body.dek.key).toBe((await f.t.deps.keyService.getActiveProjectKey(f.projectId)).key.toString('base64'));
    expect(body.expiresInSec).toBeGreaterThanOrEqual(86395);
    expect(body.expiresInSec).toBeLessThanOrEqual(86400);
    expect(Number.isNaN(Date.parse(body.expiresAt))).toBe(false);

    const { rows } = await f.t.deps.pool.query(
      `SELECT action, result, detail FROM audit_log WHERE action IN ('edit_session.issue', 'key.fetch') ORDER BY id`,
    );
    expect(rows).toEqual([
      {
        action: 'edit_session.issue',
        result: 'ok',
        detail: { editSessionId: expect.any(String), cloneId: expect.any(String), version: 1 },
      },
      { action: 'key.fetch', result: 'ok', detail: { version: 1, nameKey: true, via: 'edit_session' } },
    ]);
  });

  test('issue requires a fresh login', async () => {
    const f = await setup();
    const login = await f.t.loginAs(f.member);
    const refreshed = await f.t.app.inject({
      method: 'POST',
      url: '/auth/refresh',
      payload: { refreshToken: login.refreshToken },
    });
    expect(refreshed.statusCode).toBe(200);
    const res = await issueRaw(f, refreshed.json().accessToken);
    expect(res.statusCode).toBe(401);
    expect(res.json()).toEqual({ error: 'REAUTH_REQUIRED' });
    const { rows } = await f.t.deps.pool.query(
      `SELECT result, detail FROM audit_log WHERE action = 'edit_session.issue'`,
    );
    expect(rows).toEqual([{ result: 'denied', detail: { reason: 'reauth_required' } }]);
  });

  test('issue is refused once the login is older than EDIT_SESSION_LOGIN_MAX_AGE_SEC', async () => {
    const f = await setup();
    const loggedInAt = Date.now();
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(loggedInAt + 302_000);
      const stale = await issueRaw(f, f.memberToken);
      expect(stale.statusCode).toBe(401);
      expect(stale.json()).toEqual({ error: 'REAUTH_REQUIRED' });
      const { rows } = await f.t.deps.pool.query('SELECT count(*)::int AS n FROM edit_sessions');
      expect(rows[0].n).toBe(0);

      vi.setSystemTime(loggedInAt + 290_000);
      expect((await issueRaw(f, f.memberToken)).statusCode).toBe(201);
    } finally {
      vi.useRealTimers();
    }
  });

  test('non-member gets 403 and disabled user is rejected on issue', async () => {
    const f = await setup();
    const outsider = await f.t.createUser('developer');
    const outsiderLogin = await f.t.loginAs(outsider);
    for (const url of [`/projects/${f.projectId}/edit-sessions`, `/projects/${randomUUID()}/edit-sessions`]) {
      const res = await f.t.app.inject({
        method: 'POST',
        url,
        headers: bearer(outsiderLogin.accessToken),
        payload: { cloneId: randomUUID() },
      });
      expect(res.statusCode, url).toBe(403);
      expect(res.json()).toEqual({ error: 'FORBIDDEN' });
    }

    expect((await admin(f, 'POST', `/admin/users/${f.member.id}/disable`)).statusCode).toBe(200);
    const disabled = await issueRaw(f, f.memberToken);
    expect(disabled.statusCode).toBe(401);
    expect(disabled.json()).toEqual({ error: 'USER_DISABLED' });

    const { rows } = await f.t.deps.pool.query('SELECT count(*)::int AS n FROM edit_sessions');
    expect(rows[0].n).toBe(0);
    const { rows: audits } = await f.t.deps.pool.query(
      `SELECT result, detail FROM audit_log WHERE action = 'edit_session.issue' ORDER BY id`,
    );
    expect(audits).toEqual([
      { result: 'denied', detail: { reason: 'not_member' } },
      { result: 'denied', detail: { reason: 'not_member' } },
    ]);
  });

  test('issue is limited per IP by TOKEN_RATE_LIMIT_PER_MIN, and the 429 is not audited', async () => {
    const f = await setup({ config: { tokenRateLimitPerMin: 3 } });
    const send = (remoteAddress?: string) =>
      f.t.app.inject({
        method: 'POST',
        url: `/projects/${f.projectId}/edit-sessions`,
        remoteAddress,
        headers: bearer(f.memberToken),
        payload: { cloneId: randomUUID() },
      });

    for (let i = 0; i < 3; i++) expect((await send()).statusCode).toBe(201);
    const limited = await send();
    expect(limited.statusCode).toBe(429);
    expect(limited.json()).toEqual({ error: 'RATE_LIMITED' });
    expect((await send('203.0.113.9')).statusCode).toBe(201);

    const { rows } = await f.t.deps.pool.query(
      `SELECT result, count(*)::int AS n FROM audit_log WHERE action = 'edit_session.issue' GROUP BY result`,
    );
    expect(rows).toEqual([{ result: 'ok', n: 4 }]);
  });

  test('issue rejects a malformed body or project id', async () => {
    const f = await setup();
    for (const payload of [{}, { cloneId: 'not-a-uuid' }, { cloneId: randomUUID(), extra: 1 }]) {
      const res = await f.t.app.inject({
        method: 'POST',
        url: `/projects/${f.projectId}/edit-sessions`,
        headers: bearer(f.memberToken),
        payload,
      });
      expect(res.statusCode, JSON.stringify(payload)).toBe(400);
    }
    const res = await f.t.app.inject({
      method: 'POST',
      url: '/projects/not-a-uuid/edit-sessions',
      headers: bearer(f.memberToken),
      payload: { cloneId: randomUUID() },
    });
    expect(res.statusCode).toBe(400);
  });

  test('heartbeat returns active status', async () => {
    const f = await setup();
    const s = await issue(f);
    const res = await heartbeat(f, s.token);
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body).toEqual({
      status: 'active',
      expiresAt: s.expiresAt,
      expiresInSec: expect.any(Number),
      activeVersion: 1,
      rekeyRequired: false,
    });
    expect(body.expiresInSec).toBeGreaterThan(86390);
    const { rows } = await f.t.deps.pool.query(`SELECT count(*)::int AS n FROM audit_log WHERE action = 'edit_session.auth'`);
    expect(rows[0].n).toBe(0);
  });

  test('heartbeat after disable returns EDIT_SESSION_USER_DISABLED', async () => {
    const f = await setup();
    const s = await issue(f);
    expect((await admin(f, 'POST', `/admin/users/${f.member.id}/disable`)).statusCode).toBe(200);
    const res = await heartbeat(f, s.token);
    expect(res.statusCode).toBe(401);
    expect(res.json()).toEqual({ error: 'EDIT_SESSION_USER_DISABLED' });
    const { rows } = await f.t.deps.pool.query(
      `SELECT user_id, project_id, result, detail FROM audit_log WHERE action = 'edit_session.auth'`,
    );
    expect(rows).toEqual([
      {
        user_id: f.member.id,
        project_id: f.projectId,
        result: 'denied',
        detail: { reason: 'user_disabled', route: '/edit-sessions/current/heartbeat' },
      },
    ]);
  });

  test('heartbeat after admin session revoke returns EDIT_SESSION_REVOKED', async () => {
    const f = await setup();
    const s = await issue(f);
    expect((await admin(f, 'POST', `/admin/users/${f.member.id}/sessions/revoke`)).statusCode).toBe(200);
    const res = await heartbeat(f, s.token);
    expect(res.statusCode).toBe(401);
    expect(res.json()).toEqual({ error: 'EDIT_SESSION_REVOKED' });
  });

  test('heartbeat after expiry returns EDIT_SESSION_EXPIRED', async () => {
    const f = await setup();
    const s = await issue(f);
    await f.t.deps.pool.query(`UPDATE edit_sessions SET expires_at = now() - interval '1 second'`);
    const res = await heartbeat(f, s.token);
    expect(res.statusCode).toBe(401);
    expect(res.json()).toEqual({ error: 'EDIT_SESSION_EXPIRED' });
  });

  test('removing another member bumps activeVersion and keeps old keys readable', async () => {
    const f = await setup();
    const other = await f.t.createUser('developer');
    await f.t.deps.projectService.addMember(f.projectId, other.id);
    const otherLogin = await f.t.loginAs(other);
    const mine = await issue(f);
    const theirs = await issue(f, otherLogin.accessToken);

    expect((await admin(f, 'DELETE', `/admin/projects/${f.projectId}/members/${other.id}`)).statusCode).toBe(200);

    const res = await heartbeat(f, mine.token);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ status: 'active', activeVersion: 2, rekeyRequired: true });

    const old = await f.t.app.inject({ method: 'GET', url: '/edit-sessions/current/keys/1', headers: bearer(mine.token) });
    expect(old.statusCode).toBe(200);
    expect(old.headers['cache-control']).toBe('no-store');
    expect(old.json()).toEqual({ version: 1, key: mine.dek.key, status: 'readonly' });

    const removed = await heartbeat(f, theirs.token);
    expect(removed.statusCode).toBe(401);
    expect(removed.json()).toEqual({ error: 'EDIT_SESSION_NOT_MEMBER' });
  });

  test('GET keys returns current dek and name key', async () => {
    const f = await setup();
    const s = await issue(f);
    expect((await admin(f, 'POST', `/admin/projects/${f.projectId}/keys/rotate`)).statusCode).toBe(200);
    const res = await f.t.app.inject({ method: 'GET', url: '/edit-sessions/current/keys', headers: bearer(s.token) });
    expect(res.statusCode).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    const body = res.json();
    expect(body).toEqual({ dek: { version: 2, key: expect.any(String) }, nameKey: s.nameKey });
    expect(body.dek.key).toBe((await f.t.deps.keyService.getProjectKey(f.projectId, 2)).key.toString('base64'));
  });

  // The DEK is read before the session is checked again; a rotation that commits in between must
  // not hand out the previous version as the one to save with.
  function rotateAfterFirstRead(f: Fixture) {
    const keys = f.t.deps.keyService;
    const original = keys.getActiveProjectKey.bind(keys);
    return vi.spyOn(keys, 'getActiveProjectKey').mockImplementationOnce(async (projectId) => {
      const key = await original(projectId);
      await f.t.deps.projectService.rotateKey(projectId);
      return key;
    });
  }

  // The member is removed right after the given call to validate, which rotates the DEK again.
  function removeAfterCheck(f: Fixture, call: number) {
    const sessions = f.t.deps.editSessionService;
    const original = sessions.validate.bind(sessions);
    let calls = 0;
    return vi.spyOn(sessions, 'validate').mockImplementation(async (token) => {
      const status = await original(token);
      if (++calls === call) await f.t.deps.projectService.removeMember(f.projectId, f.member.id);
      return status;
    });
  }

  // The version the given call to validate reports is rotated out and destroyed right after it.
  function destroyAfterCheck(f: Fixture, call: number) {
    const sessions = f.t.deps.editSessionService;
    const original = sessions.validate.bind(sessions);
    let calls = 0;
    return vi.spyOn(sessions, 'validate').mockImplementation(async (token) => {
      const status = await original(token);
      if (++calls === call) {
        const keys = `/admin/projects/${f.projectId}/keys`;
        expect((await admin(f, 'POST', `${keys}/rotate`)).statusCode).toBe(200);
        expect((await admin(f, 'POST', `${keys}/${status.activeVersion}/destroy`, { force: true })).statusCode).toBe(204);
      }
      return status;
    });
  }

  const deniedRows = async (f: Fixture) =>
    (await f.t.deps.pool.query(`SELECT action, user_id, project_id, detail FROM audit_log WHERE result = 'denied' ORDER BY id`))
      .rows;

  const keyB64 = async (f: Fixture, version: number) =>
    (await f.t.deps.keyService.getProjectKey(f.projectId, version)).key.toString('base64');

  // Every key buffer the routes read from here on, to look at once the answer is out.
  function collectKeys(f: Fixture): Buffer[] {
    const keys = f.t.deps.keyService;
    const read: Buffer[] = [];
    const active = keys.getActiveProjectKey.bind(keys);
    const byVersion = keys.getProjectKey.bind(keys);
    const name = keys.getNameKey.bind(keys);
    const seen = <T>(value: T, key: Buffer): T => {
      expect(key.every((b) => b === 0)).toBe(false);
      read.push(key);
      return value;
    };
    vi.spyOn(keys, 'getActiveProjectKey').mockImplementation(async (id) => {
      const key = await active(id);
      return seen(key, key.key);
    });
    vi.spyOn(keys, 'getProjectKey').mockImplementation(async (id, version) => {
      const key = await byVersion(id, version);
      return seen(key, key.key);
    });
    vi.spyOn(keys, 'getNameKey').mockImplementation(async (id) => {
      const key = await name(id);
      return seen(key, key);
    });
    return read;
  }

  const allZero = (keys: Buffer[]): boolean[] => keys.map((key) => key.every((b) => b === 0));

  // Runs `change` once, after the next key read and before the route goes on with it.
  function afterNextRead(f: Fixture, method: 'getActiveProjectKey' | 'getProjectKey', change: () => Promise<void>): void {
    const keys = f.t.deps.keyService;
    if (method === 'getActiveProjectKey') {
      const read = keys.getActiveProjectKey.bind(keys);
      vi.spyOn(keys, method).mockImplementationOnce(async (id) => {
        const key = await read(id);
        await change();
        return key;
      });
    } else {
      const read = keys.getProjectKey.bind(keys);
      vi.spyOn(keys, method).mockImplementationOnce(async (id, version) => {
        const key = await read(id, version);
        await change();
        return key;
      });
    }
  }

  const losesAccess = [
    {
      change: 'a member removal',
      reason: 'not_member',
      apply: async (f: Fixture) => {
        const res = await admin(f, 'DELETE', `/admin/projects/${f.projectId}/members/${f.member.id}`);
        expect(res.statusCode).toBe(200);
      },
    },
    {
      change: 'a disable',
      reason: 'user_disabled',
      apply: async (f: Fixture) => {
        expect((await admin(f, 'POST', `/admin/users/${f.member.id}/disable`)).statusCode).toBe(200);
      },
    },
  ];

  test.each(losesAccess)('$change during the key read of an issue: no key and no session', async ({ reason, apply }) => {
    const f = await setup();
    const read = collectKeys(f);
    afterNextRead(f, 'getActiveProjectKey', () => apply(f));

    const res = await issueRaw(f, f.memberToken);

    expect(res.statusCode).toBe(403);
    expect(res.json()).toEqual({ error: 'FORBIDDEN' });
    // The data key and the name key.
    expect(allZero(read)).toEqual([true, true]);
    const { rows } = await f.t.deps.pool.query(
      `SELECT action, result, detail FROM audit_log WHERE action IN ('edit_session.issue', 'key.fetch') ORDER BY id`,
    );
    expect(rows).toEqual([{ action: 'edit_session.issue', result: 'denied', detail: { reason } }]);
    const { rows: live } = await f.t.deps.pool.query(
      'SELECT count(*)::int AS n FROM edit_sessions WHERE revoked_at IS NULL',
    );
    expect(live[0].n).toBe(0);
  });

  test.each(
    losesAccess.flatMap((loss) => [
      { ...loss, url: '/edit-sessions/current/keys', route: '/edit-sessions/current/keys', reads: 2 },
      { ...loss, url: '/edit-sessions/current/keys/1', route: '/edit-sessions/current/keys/:version', reads: 1 },
    ]),
  )('$change during the key read of GET $route: no key', async ({ reason, apply, url, route, reads }) => {
    const f = await setup();
    const s = await issue(f);
    const read = collectKeys(f);
    afterNextRead(f, url.endsWith('/1') ? 'getProjectKey' : 'getActiveProjectKey', () => apply(f));

    const res = await f.t.app.inject({ method: 'GET', url, headers: bearer(s.token) });

    expect(res.statusCode).toBe(401);
    expect(res.json()).toEqual({ error: `EDIT_SESSION_${reason.toUpperCase()}` });
    expect(allZero(read)).toEqual(Array(reads).fill(true));
    const { rows } = await f.t.deps.pool.query(
      `SELECT action, result, detail FROM audit_log
        WHERE action = 'edit_session.auth' OR (action = 'key.fetch' AND id > (
          SELECT max(id) FROM audit_log WHERE action = 'edit_session.issue')) ORDER BY id`,
    );
    // The first key.fetch belongs to the issue above.
    expect(rows).toEqual([
      { action: 'key.fetch', result: 'ok', detail: { version: 1, nameKey: true, via: 'edit_session' } },
      { action: 'edit_session.auth', result: 'denied', detail: { reason, route } },
    ]);
  });

  // A removal or a disable ends the sessions itself. Here only the route can end the one it has just made.
  test('an issue that fails during the key read leaves no session', async () => {
    const f = await setup();
    const read = collectKeys(f);
    f.t.deps.keyService.getNameKey = async () => {
      throw new Error('boom');
    };

    const res = await issueRaw(f, f.memberToken);

    expect(res.statusCode).toBe(500);
    expect(res.json()).toEqual({ error: 'INTERNAL' });
    expect(allZero(read)).toEqual([true]);
    const { rows } = await f.t.deps.pool.query('SELECT revoked_at IS NOT NULL AS ended FROM edit_sessions');
    expect(rows).toEqual([{ ended: true }]);
  });

  test('issue zeroes the keys it read once they are in the answer, a replaced one too', async () => {
    const f = await setup();
    const read = collectKeys(f);
    const first = await issue(f);
    expect(allZero(read)).toEqual([true, true]);

    rotateAfterFirstRead(f);
    const second = await issue(f);
    expect(second.dek.version).toBe(2);
    // The replaced version 1, the name key, version 2.
    expect(allZero(read.slice(2))).toEqual([true, true, true]);
    expect([first.dek.key, second.dek.key]).toEqual([await keyB64(f, 1), await keyB64(f, 2)]);
  });

  test('GET keys zeroes the keys it read once they are in the answer, a replaced one too', async () => {
    const f = await setup();
    const s = await issue(f);
    const read = collectKeys(f);
    const get = (url: string) => f.t.app.inject({ method: 'GET', url, headers: bearer(s.token) });

    const current = await get('/edit-sessions/current/keys');
    expect(current.json()).toEqual({ dek: s.dek, nameKey: s.nameKey });
    expect(allZero(read)).toEqual([true, true]);

    rotateAfterFirstRead(f);
    const rotated = await get('/edit-sessions/current/keys');
    expect(rotated.json().dek.version).toBe(2);
    expect(allZero(read.slice(2))).toEqual([true, true, true]);

    const one = await get('/edit-sessions/current/keys/1');
    expect(one.json()).toEqual({ version: 1, key: s.dek.key, status: 'readonly' });
    expect(allZero(read.slice(5))).toEqual([true]);
  });

  test('issue returns the DEK rotated in while it was being issued', async () => {
    const f = await setup();
    rotateAfterFirstRead(f);
    const body = await issue(f);
    expect(body.dek).toEqual({ version: 2, key: await keyB64(f, 2) });
  });

  test('GET keys returns the DEK rotated in while it was being read', async () => {
    const f = await setup();
    const s = await issue(f);
    rotateAfterFirstRead(f);
    const res = await f.t.app.inject({ method: 'GET', url: '/edit-sessions/current/keys', headers: bearer(s.token) });
    expect(res.statusCode).toBe(200);
    expect(res.json().dek).toEqual({ version: 2, key: await keyB64(f, 2) });
  });

  test('issue never returns the DEK created by a removal after the check', async () => {
    const f = await setup();
    rotateAfterFirstRead(f);
    removeAfterCheck(f, 1);
    const body = await issue(f);
    expect(await f.t.deps.projectService.get(f.projectId)).toMatchObject({ activeVersion: 3 });
    expect(body.dek).toEqual({ version: 2, key: await keyB64(f, 2) });
  });

  test('GET keys never returns the DEK created by a removal after the check', async () => {
    const f = await setup();
    const s = await issue(f);
    rotateAfterFirstRead(f);
    // Call 1 is the requireEditSession preHandler; call 2 is the check after the key read.
    removeAfterCheck(f, 2);
    const res = await f.t.app.inject({ method: 'GET', url: '/edit-sessions/current/keys', headers: bearer(s.token) });
    expect(res.statusCode).toBe(200);
    expect(await f.t.deps.projectService.get(f.projectId)).toMatchObject({ activeVersion: 3 });
    expect(res.json().dek).toEqual({ version: 2, key: await keyB64(f, 2) });
  });

  test('issue records the refusal when the DEK is destroyed while it is being issued', async () => {
    const f = await setup();
    rotateAfterFirstRead(f);
    destroyAfterCheck(f, 1);
    const res = await issueRaw(f, f.memberToken);
    expect(res.statusCode).toBe(410);
    expect(res.json()).toEqual({ error: 'KEY_DESTROYED' });
    expect(await deniedRows(f)).toEqual([
      { action: 'edit_session.issue', user_id: f.member.id, project_id: f.projectId, detail: { reason: 'key_destroyed' } },
    ]);
  });

  test('GET keys records the refusal when the DEK is destroyed while it is being read', async () => {
    const f = await setup();
    const s = await issue(f);
    rotateAfterFirstRead(f);
    // Call 1 is the requireEditSession preHandler; call 2 is the check after the key read.
    destroyAfterCheck(f, 2);
    const res = await f.t.app.inject({ method: 'GET', url: '/edit-sessions/current/keys', headers: bearer(s.token) });
    expect(res.statusCode).toBe(410);
    expect(res.json()).toEqual({ error: 'KEY_DESTROYED' });
    expect(await deniedRows(f)).toEqual([
      {
        action: 'key.fetch',
        user_id: f.member.id,
        project_id: f.projectId,
        detail: { version: 2, reason: 'destroyed', via: 'edit_session' },
      },
    ]);
  });

  test('GET keys by version gives 404 for unknown and 410 for destroyed versions', async () => {
    const f = await setup();
    const s = await issue(f);
    expect((await admin(f, 'POST', `/admin/projects/${f.projectId}/keys/rotate`)).statusCode).toBe(200);
    const destroy = await admin(f, 'POST', `/admin/projects/${f.projectId}/keys/1/destroy`, { force: true });
    expect(destroy.statusCode).toBe(204);
    const destroyed = await f.t.app.inject({ method: 'GET', url: '/edit-sessions/current/keys/1', headers: bearer(s.token) });
    expect(destroyed.statusCode).toBe(410);
    expect(destroyed.json()).toEqual({ error: 'KEY_DESTROYED' });
    const missing = await f.t.app.inject({ method: 'GET', url: '/edit-sessions/current/keys/99', headers: bearer(s.token) });
    expect(missing.statusCode).toBe(404);
    expect(missing.json()).toEqual({ error: 'NOT_FOUND' });
    for (const version of ['0', '-1', '1.5', 'abc', '99999999999', '2147483648']) {
      const bad = await f.t.app.inject({ method: 'GET', url: `/edit-sessions/current/keys/${version}`, headers: bearer(s.token) });
      expect(bad.statusCode, version).toBe(400);
      expect(bad.json().error).toBe('BAD_REQUEST');
    }
    const { rows } = await f.t.deps.pool.query(
      `SELECT result, detail FROM audit_log WHERE action = 'key.fetch' AND result = 'denied' ORDER BY id`,
    );
    expect(rows).toEqual([
      { result: 'denied', detail: { version: 1, reason: 'destroyed', via: 'edit_session' } },
      { result: 'denied', detail: { version: 99, reason: 'not_found', via: 'edit_session' } },
    ]);
  });

  const rekeyLease = (f: Fixture, method: 'POST' | 'DELETE', token: string) =>
    f.t.app.inject({ method, url: '/edit-sessions/current/rekey-lease', headers: bearer(token) });

  const rekeyComplete = (f: Fixture, token: string, version: number) =>
    f.t.app.inject({
      method: 'POST',
      url: '/edit-sessions/current/rekey-complete',
      headers: bearer(token),
      payload: { version },
    });

  const leaseHolder = async (f: Fixture): Promise<string | null> => {
    const { rows } = await f.t.deps.pool.query('SELECT rekey_lease_session FROM projects WHERE id = $1', [f.projectId]);
    return rows[0].rekey_lease_session;
  };

  test('rekey-complete via edit session needs the lease and clears rekeyRequired', async () => {
    const f = await setup();
    const other = await f.t.createUser('developer');
    await f.t.deps.projectService.addMember(f.projectId, other.id);
    const s = await issue(f);
    expect((await admin(f, 'DELETE', `/admin/projects/${f.projectId}/members/${other.id}`)).statusCode).toBe(200);

    const noLease = await rekeyComplete(f, s.token, 2);
    expect(noLease.statusCode).toBe(409);
    expect(noLease.json()).toEqual({ error: 'REKEY_LEASE_REQUIRED' });
    expect((await heartbeat(f, s.token)).json()).toMatchObject({ rekeyRequired: true });

    expect((await rekeyLease(f, 'POST', s.token)).statusCode).toBe(200);
    const stale = await rekeyComplete(f, s.token, 1);
    expect(stale.statusCode).toBe(409);
    expect(stale.json()).toEqual({ error: 'REKEY_STALE' });
    expect((await rekeyComplete(f, s.token, 2)).statusCode).toBe(204);
    expect((await heartbeat(f, s.token)).json()).toMatchObject({ activeVersion: 2, rekeyRequired: false });
    expect(await leaseHolder(f)).toBeNull();
    expect((await rekeyComplete(f, s.token, 0)).statusCode).toBe(400);
  });

  test('rekey-lease is held by one edit session at a time', async () => {
    const f = await setup();
    const a = await issue(f);
    const b = await issue(f);

    const res = await rekeyLease(f, 'POST', a.token);
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(Object.keys(body).sort()).toEqual(['activeVersion', 'expiresAt', 'expiresInSec']);
    expect(body).toMatchObject({ activeVersion: 1, expiresInSec: 1800 });
    expect(Number.isNaN(Date.parse(body.expiresAt))).toBe(false);
    for (const secret of [a.token, a.dek.key, a.nameKey]) expect(res.body).not.toContain(secret);

    const busy = await rekeyLease(f, 'POST', b.token);
    expect(busy.statusCode).toBe(409);
    expect(busy.json()).toEqual({ error: 'REKEY_IN_PROGRESS' });
    expect((await rekeyComplete(f, b.token, 1)).json()).toEqual({ error: 'REKEY_LEASE_REQUIRED' });

    const notMine = await rekeyLease(f, 'DELETE', b.token);
    expect(notMine.statusCode).toBe(204);
    expect(notMine.body).toBe('');
    expect((await rekeyLease(f, 'POST', b.token)).statusCode).toBe(409);
    expect((await rekeyLease(f, 'DELETE', a.token)).statusCode).toBe(204);
    expect((await rekeyLease(f, 'POST', b.token)).statusCode).toBe(200);

    const ended = await f.t.app.inject({ method: 'DELETE', url: '/edit-sessions/current', headers: bearer(b.token) });
    expect(ended.statusCode).toBe(204);
    expect((await rekeyLease(f, 'POST', a.token)).statusCode).toBe(200);
    expect(await leaseHolder(f)).not.toBeNull();

    const { rows } = await f.t.deps.pool.query(
      `SELECT action, result, detail FROM audit_log WHERE action IN ('rekey.lease', 'rekey.release') ORDER BY id`,
    );
    const ok = { version: 1, leaseSec: 1800, rekeyRequired: false };
    expect(rows).toEqual([
      { action: 'rekey.lease', result: 'ok', detail: ok },
      { action: 'rekey.lease', result: 'denied', detail: { reason: 'in_progress' } },
      { action: 'rekey.lease', result: 'denied', detail: { reason: 'in_progress' } },
      { action: 'rekey.release', result: 'ok', detail: {} },
      { action: 'rekey.lease', result: 'ok', detail: ok },
      { action: 'rekey.lease', result: 'ok', detail: ok },
    ]);
  });

  test('rekey-lease length follows REKEY_LEASE_SEC', async () => {
    const f = await setup({ config: { rekeyLeaseSec: 120 } });
    const s = await issue(f);
    const res = await rekeyLease(f, 'POST', s.token);
    expect(res.statusCode).toBe(200);
    expect(res.json().expiresInSec).toBe(120);
  });

  test('DELETE ends only this session', async () => {
    const f = await setup();
    const first = await issue(f);
    const second = await issue(f);
    const res = await f.t.app.inject({ method: 'DELETE', url: '/edit-sessions/current', headers: bearer(first.token) });
    expect(res.statusCode).toBe(204);
    expect((await heartbeat(f, first.token)).json()).toEqual({ error: 'EDIT_SESSION_REVOKED' });
    expect((await heartbeat(f, second.token)).json()).toMatchObject({ status: 'active' });
    const { rows } = await f.t.deps.pool.query(`SELECT result, detail FROM audit_log WHERE action = 'edit_session.end'`);
    expect(rows).toEqual([{ result: 'ok', detail: { editSessionId: expect.any(String) } }]);
  });

  test('missing or malformed bearer gives EDIT_SESSION_INVALID', async () => {
    const f = await setup();
    const requests = [
      { method: 'POST', url: '/edit-sessions/current/heartbeat' },
      { method: 'GET', url: '/edit-sessions/current/keys' },
      { method: 'GET', url: '/edit-sessions/current/keys/1' },
      { method: 'POST', url: '/edit-sessions/current/rekey-complete', payload: { version: 1 } },
      { method: 'POST', url: '/edit-sessions/current/rekey-lease' },
      { method: 'DELETE', url: '/edit-sessions/current/rekey-lease' },
      { method: 'DELETE', url: '/edit-sessions/current' },
    ] as const;
    for (const headers of [{}, { authorization: 'Basic abc' }, bearer('x'.repeat(43)), bearer(f.memberToken)]) {
      for (const r of requests) {
        const res = await f.t.app.inject({ ...r, headers });
        expect(res.statusCode, `${r.method} ${r.url}`).toBe(401);
        expect(res.json()).toEqual({ error: 'EDIT_SESSION_INVALID' });
      }
    }
    const { rows } = await f.t.deps.pool.query(
      `SELECT DISTINCT result, detail->>'reason' AS reason FROM audit_log WHERE action = 'edit_session.auth'`,
    );
    expect(rows).toEqual([{ result: 'denied', reason: 'invalid' }]);
  });

  test('per-session rate limit is independent across sessions', async () => {
    const f = await setup({ config: { editSessionRateLimitPerMin: 2 } });
    const a = await issue(f);
    const b = await issue(f);
    expect((await heartbeat(f, a.token)).statusCode).toBe(200);
    expect((await heartbeat(f, a.token)).statusCode).toBe(200);
    const limited = await heartbeat(f, a.token);
    expect(limited.statusCode).toBe(429);
    expect((await heartbeat(f, b.token)).statusCode).toBe(200);
  });

  test('unknown tokens are capped per IP before they are audited, valid sessions are not', async () => {
    const f = await setup({ config: { tokenRateLimitPerMin: 3 } });
    const s = await issue(f);
    const statuses: number[] = [];
    for (let i = 0; i < 5; i++) statuses.push((await heartbeat(f, randomBytes(32).toString('base64url'))).statusCode);
    expect(statuses).toEqual([401, 401, 401, 429, 429]);
    const limited = await heartbeat(f, randomBytes(32).toString('base64url'));
    expect(limited.json()).toEqual({ error: 'RATE_LIMITED' });
    expect(Number(limited.headers['retry-after'])).toBeGreaterThan(0);
    const { rows } = await f.t.deps.pool.query(`SELECT count(*)::int AS n FROM audit_log WHERE action = 'edit_session.auth'`);
    expect(rows[0].n).toBe(3);
    for (let i = 0; i < 5; i++) expect((await heartbeat(f, s.token)).statusCode).toBe(200);
  });

  test('once-valid tokens are capped per token across routes before they are audited', async () => {
    const f = await setup({ config: { editSessionRateLimitPerMin: 2 } });
    const a = await issue(f);
    const b = await issue(f);
    expect((await admin(f, 'POST', `/admin/users/${f.member.id}/sessions/revoke`)).statusCode).toBe(200);
    expect((await heartbeat(f, a.token)).statusCode).toBe(401);
    expect((await heartbeat(f, a.token)).statusCode).toBe(401);
    const limited = await heartbeat(f, a.token);
    expect(limited.statusCode).toBe(429);
    expect(Number(limited.headers['retry-after'])).toBeGreaterThan(0);
    const keys = await f.t.app.inject({ method: 'GET', url: '/edit-sessions/current/keys', headers: bearer(a.token) });
    expect(keys.statusCode).toBe(429);
    expect(await heartbeat(f, b.token).then((r) => r.json())).toEqual({ error: 'EDIT_SESSION_REVOKED' });
    expect((await heartbeat(f, randomBytes(32).toString('base64url'))).statusCode).toBe(401);
    const { rows } = await f.t.deps.pool.query(
      `SELECT detail->>'reason' AS reason, count(*)::int AS n FROM audit_log
       WHERE action = 'edit_session.auth' GROUP BY 1 ORDER BY 1`,
    );
    expect(rows).toEqual([
      { reason: 'invalid', n: 1 },
      { reason: 'revoked', n: 3 },
    ]);
  });

  test('secrets never reach audit detail or logs', async () => {
    const lines: string[] = [];
    const f = await setup({ logger: { level: 'trace', stream: { write: (line) => void lines.push(line) } } });
    const s = await issue(f);
    expect((await heartbeat(f, s.token)).statusCode).toBe(200);
    const keys = await f.t.app.inject({ method: 'GET', url: '/edit-sessions/current/keys', headers: bearer(s.token) });
    expect(keys.statusCode).toBe(200);
    const v1 = await f.t.app.inject({ method: 'GET', url: '/edit-sessions/current/keys/1', headers: bearer(s.token) });
    expect(v1.statusCode).toBe(200);
    expect((await rekeyLease(f, 'POST', s.token)).statusCode).toBe(200);
    expect((await rekeyLease(f, 'DELETE', s.token)).statusCode).toBe(204);
    await f.t.app.inject({ method: 'DELETE', url: '/edit-sessions/current', headers: bearer(s.token) });

    const logs = lines.join('\n');
    expect(logs.length).toBeGreaterThan(0);
    const { rows } = await f.t.deps.pool.query<{ detail: unknown }>('SELECT detail FROM audit_log');
    const audit = JSON.stringify(rows);
    for (const secret of [s.token, s.dek.key, s.nameKey, f.memberToken]) {
      expect(logs).not.toContain(secret);
      expect(audit).not.toContain(secret);
    }
  });
});
