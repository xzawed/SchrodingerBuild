import { randomBytes, randomUUID } from 'node:crypto';
import { decryptFile, encryptFile } from '@sbuild/crypto';
import type { FastifyInstance, LightMyRequestResponse } from 'fastify';
import { afterEach, describe, expect, test } from 'vitest';
import type { TokenPair } from '../src/auth/auth-service.js';
import { withTx } from '../src/db/pool.js';
import { createDeps, type AppDeps } from '../src/deps.js';
import { buildApp } from '../src/http/app.js';
import { EnvKeyProvider } from '../src/keys/key-provider.js';
import { MemoryNotifier } from '../src/mail/notifier.js';
import { UserDisabledError } from '../src/users/user-service.js';
import { createTestApp, totpCode, type TestApp, type TestUser } from './helpers/app.js';
import { writerOf } from './helpers/db.js';

const bearer = (token: string) => ({ authorization: `Bearer ${token}` });
const NEW_PASSWORD = 'long enough password';

type Method = 'GET' | 'POST' | 'DELETE';

describe('HTTP admin API', () => {
  let t: TestApp | undefined;

  afterEach(async () => {
    await t?.drop();
    t = undefined;
  });

  interface Fixture {
    t: TestApp;
    admin: TestUser;
    adminToken: string;
    req(method: Method, url: string, payload?: unknown): Promise<LightMyRequestResponse>;
  }

  async function setup(opts: Parameters<typeof createTestApp>[0] = {}): Promise<Fixture> {
    const app = await createTestApp(opts);
    t = app;
    const admin = await app.createUser('admin');
    const { accessToken } = await app.loginAs(admin);
    return {
      t: app,
      admin,
      adminToken: accessToken,
      req: (method, url, payload) =>
        app.app.inject({
          method,
          url,
          headers: bearer(accessToken),
          ...(payload !== undefined && { payload: payload as object }),
        }),
    };
  }

  const projectName = () => `p-${randomBytes(4).toString('hex')}`;

  async function memberOf(f: Fixture, user: TestUser, count: number): Promise<string[]> {
    const ids: string[] = [];
    for (let i = 0; i < count; i++) {
      const id = await f.t.deps.projectService.create(projectName());
      await f.t.deps.projectService.addMember(id, user.id);
      ids.push(id);
    }
    return ids;
  }

  test('developer gets 403 on every /admin route', async () => {
    const f = await setup();
    const dev = await f.t.createUser('developer');
    const { accessToken } = await f.t.loginAs(dev);
    const projectId = await f.t.deps.projectService.create(projectName());
    await f.t.deps.projectService.addMember(projectId, dev.id);
    const routes: Array<{ method: Method; url: string; payload?: object }> = [
      { method: 'GET', url: '/admin/users' },
      { method: 'POST', url: '/admin/users', payload: { email: 'x@test.local', role: 'admin' } },
      { method: 'POST', url: `/admin/users/${f.admin.id}/disable` },
      { method: 'POST', url: `/admin/users/${f.admin.id}/invite` },
      { method: 'POST', url: `/admin/users/${f.admin.id}/sessions/revoke` },
      { method: 'POST', url: `/admin/users/${f.admin.id}/totp/reset` },
      { method: 'POST', url: `/admin/users/${f.admin.id}/password/reset` },
      { method: 'POST', url: `/admin/users/${f.admin.id}/enable` },
      { method: 'POST', url: `/admin/users/${f.admin.id}/unlock` },
      { method: 'GET', url: '/admin/projects' },
      { method: 'GET', url: `/admin/projects/${projectId}/members` },
      { method: 'POST', url: '/admin/projects', payload: { name: 'by-dev' } },
      { method: 'POST', url: `/admin/projects/${projectId}/members`, payload: { userId: f.admin.id } },
      { method: 'DELETE', url: `/admin/projects/${projectId}/members/${dev.id}` },
      { method: 'POST', url: `/admin/projects/${projectId}/keys/rotate` },
      { method: 'POST', url: `/admin/projects/${projectId}/keys/1/destroy` },
      { method: 'POST', url: '/admin/master-key/rotate' },
      { method: 'POST', url: '/admin/root-key/rewrap' },
      { method: 'GET', url: '/admin/audit?limit=10' },
      { method: 'POST', url: `/admin/projects/${projectId}/deploy-credentials`, payload: { label: 'by-dev' } },
      { method: 'GET', url: `/admin/projects/${projectId}/deploy-credentials` },
      { method: 'POST', url: `/admin/projects/${projectId}/deploy-credentials/${randomUUID()}/revoke` },
    ];
    for (const r of routes) {
      const res = await f.t.app.inject({ ...r, headers: bearer(accessToken) });
      expect(res.statusCode, `${r.method} ${r.url}`).toBe(403);
      expect(res.json()).toEqual({ error: 'FORBIDDEN' });
      const anonymous = await f.t.app.inject(r);
      expect(anonymous.statusCode, `${r.method} ${r.url}`).toBe(401);
    }

    const { pool, projectService } = f.t.deps;
    expect(await projectService.get(projectId)).toMatchObject({ activeVersion: 1, rekeyRequired: false });
    expect(await projectService.isMember(projectId, dev.id)).toBe(true);
    const { rows } = await pool.query(
      `SELECT (SELECT count(*)::int FROM users) AS users, (SELECT count(*)::int FROM projects) AS projects,
              (SELECT count(*)::int FROM master_keys) AS masters,
              (SELECT count(*)::int FROM users WHERE disabled_at IS NOT NULL) AS disabled`,
    );
    expect(rows[0]).toEqual({ users: 2, projects: 1, masters: 1, disabled: 0 });
    const links = await pool.query('SELECT count(*)::int AS n FROM account_links');
    expect(links.rows[0].n).toBe(0);

    // One row per refusal, with the route's template. The requests without a token left none.
    const denied = await pool.query(
      `SELECT user_id, project_id, result, ip, client, detail FROM audit_log WHERE action = 'admin.denied' ORDER BY id`,
    );
    expect(denied.rows).toEqual(
      routes.map((r) => ({
        user_id: dev.id,
        project_id: null,
        result: 'denied',
        ip: '127.0.0.1',
        client: 'unknown',
        detail: { method: r.method, route: templateOf(r.url) },
      })),
    );
  });

  // The path as the server registered it: no id and no query.
  function templateOf(url: string): string {
    return url
      .replace(/\?.*$/, '')
      .replace(/(\/users)\/[0-9a-f-]{36}/, '$1/:id')
      .replace(/(\/projects)\/[0-9a-f-]{36}/, '$1/:id')
      .replace(/(\/members)\/[0-9a-f-]{36}/, '$1/:userId')
      .replace(/(\/deploy-credentials)\/[0-9a-f-]{36}/, '$1/:credentialId')
      .replace(/(\/keys)\/\d+/, '$1/:version');
  }

  test('refused admin requests are recorded up to a limit per user, and are refused past it too', async () => {
    const f = await setup({ config: { tokenRateLimitPerMin: 3 } });
    const [one, two] = [await f.t.createUser('developer'), await f.t.createUser('developer')];
    const tokens = [(await f.t.loginAs(one)).accessToken, (await f.t.loginAs(two)).accessToken];
    const rows = async (userId: string) => {
      const { rows } = await f.t.deps.pool.query(
        `SELECT count(*)::int AS n FROM audit_log WHERE action = 'admin.denied' AND user_id = $1`,
        [userId],
      );
      return rows[0].n;
    };
    for (let i = 0; i < 5; i++) {
      const res = await f.t.app.inject({ method: 'GET', url: '/admin/users', headers: bearer(tokens[0]!) });
      expect(res.statusCode).toBe(403);
    }
    expect(await rows(one.id)).toBe(3);
    const other = await f.t.app.inject({ method: 'GET', url: '/admin/projects', headers: bearer(tokens[1]!) });
    expect(other.statusCode).toBe(403);
    expect(await rows(two.id)).toBe(1);
    // The administrator's own requests do not count.
    for (let i = 0; i < 5; i++) expect((await f.req('GET', '/admin/users')).statusCode).toBe(200);
  });

  test('user emails and project names with control characters are 400', async () => {
    const f = await setup();
    for (const c of ['\u0000', '\u0007', '\n', '\u007f', '\u009b']) {
      const label = `U+${c.charCodeAt(0).toString(16)}`;
      const user = await f.req('POST', '/admin/users', { email: `a${c}b@test.local`, role: 'developer' });
      expect(user.statusCode, label).toBe(400);
      const project = await f.req('POST', '/admin/projects', { name: `a${c}b` });
      expect(project.statusCode, label).toBe(400);
      expect(project.json().error, label).toBe('BAD_REQUEST');
    }
    const { rows } = await f.t.deps.pool.query(
      'SELECT (SELECT count(*)::int FROM users) AS users, (SELECT count(*)::int FROM projects) AS projects',
    );
    expect(rows[0]).toEqual({ users: 1, projects: 0 });
    // Whitespace around the name is cut off first, as before.
    expect((await f.req('POST', '/admin/projects', { name: '\t이름 하나\n' })).statusCode).toBe(201);
    const listed = await f.req('GET', '/admin/projects');
    expect(listed.json<Array<{ name: string }>>().map((p) => p.name)).toEqual(['이름 하나']);
  });

  test('create user returns an invite url and lists the user as pending', async () => {
    const f = await setup();
    const res = await f.req('POST', '/admin/users', { email: ' New.Dev@Test.Local ', role: 'developer' });
    expect(res.statusCode).toBe(201);
    expect(res.headers['cache-control']).toBe('no-store');
    const body = res.json<{ id: string; inviteUrl: string; expiresAt: string }>();
    expect(Object.keys(body).sort()).toEqual(['expiresAt', 'id', 'inviteUrl']);
    expect(body.inviteUrl).toMatch(/^http:\/\/localhost:8080\/links\/[A-Za-z0-9_-]{43}$/);
    expect(Number.isNaN(Date.parse(body.expiresAt))).toBe(false);
    const token = body.inviteUrl.slice(body.inviteUrl.lastIndexOf('/') + 1);

    const login = await f.t.app.inject({
      method: 'POST',
      url: '/auth/login',
      payload: { email: 'new.dev@test.local', password: NEW_PASSWORD, totp: '123456' },
    });
    expect(login.statusCode).toBe(401);

    const list = await f.req('GET', '/admin/users');
    expect(list.statusCode).toBe(200);
    expect(list.json()).toEqual([
      { id: f.admin.id, email: f.admin.email, role: 'admin', disabledAt: null, state: 'active', lockedAt: null },
      { id: body.id, email: 'new.dev@test.local', role: 'developer', disabledAt: null, state: 'pending', lockedAt: null },
    ]);

    const { rows } = await f.t.deps.pool.query(
      `SELECT user_id, result, detail, detail::text AS raw FROM audit_log WHERE action = 'user.create'`,
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ user_id: f.admin.id, result: 'ok', detail: { targetUserId: body.id, role: 'developer' } });
    expect(rows[0].raw).not.toContain(token);
  });

  test('disable user rotates DEK for each member project and sets rekeyRequired', async () => {
    const f = await setup();
    const dev = await f.t.createUser('developer');
    const [a, b] = await memberOf(f, dev, 2);
    const c = await f.t.deps.projectService.create(projectName());
    const { projectService, keyService } = f.t.deps;

    const res = await f.req('POST', `/admin/users/${dev.id}/disable`);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ rotatedProjects: [a!, b!].sort(), revokedDeployCredentials: 0 });
    for (const id of [a!, b!]) {
      expect(await projectService.get(id)).toMatchObject({ rekeyRequired: true, activeVersion: 2 });
      expect((await keyService.getProjectKey(id, 1)).status).toBe('readonly');
    }
    expect(await projectService.get(c)).toMatchObject({ rekeyRequired: false, activeVersion: 1 });
    expect((await f.req('GET', '/admin/users')).json()).toContainEqual({
      id: dev.id,
      email: dev.email,
      role: 'developer',
      disabledAt: expect.any(String),
      state: 'disabled',
      lockedAt: null,
    });

    const again = await f.req('POST', `/admin/users/${dev.id}/disable`);
    expect(again.statusCode).toBe(200);
    expect(again.json()).toEqual({ rotatedProjects: [], revokedDeployCredentials: 0 });
    expect(await projectService.get(a!)).toMatchObject({ activeVersion: 2 });

    const { rows } = await f.t.deps.pool.query(
      `SELECT action, user_id, project_id, detail FROM audit_log
        WHERE action IN ('user.disable', 'dek.rotate') ORDER BY id`,
    );
    expect(rows).toEqual([
      { action: 'dek.rotate', user_id: f.admin.id, project_id: [a!, b!].sort()[0], detail: { version: 2, reason: 'user_disabled', memberId: dev.id } },
      { action: 'dek.rotate', user_id: f.admin.id, project_id: [a!, b!].sort()[1], detail: { version: 2, reason: 'user_disabled', memberId: dev.id } },
      { action: 'user.disable', user_id: f.admin.id, project_id: null, detail: { targetUserId: dev.id, rotatedProjects: [a!, b!].sort(), revokedDeployCredentials: 0 } },
    ]);
  });

  test('after disable: old access token 401, refresh 401, build token redeem 401', async () => {
    const f = await setup();
    const dev = await f.t.createUser('developer');
    const [projectId] = await memberOf(f, dev, 1);
    const session = await f.t.loginAs(dev);
    const issued = await f.t.app.inject({
      method: 'POST',
      url: `/projects/${projectId}/build-tokens`,
      headers: bearer(session.accessToken),
    });
    expect(issued.statusCode).toBe(201);

    expect((await f.req('POST', `/admin/users/${dev.id}/disable`)).statusCode).toBe(200);

    const access = await f.t.app.inject({ method: 'GET', url: '/projects', headers: bearer(session.accessToken) });
    expect(access.statusCode).toBe(401);
    expect(access.json()).toEqual({ error: 'USER_DISABLED' });
    const refresh = await f.t.app.inject({
      method: 'POST',
      url: '/auth/refresh',
      payload: { refreshToken: session.refreshToken },
    });
    expect(refresh.statusCode).toBe(401);
    const redeem = await f.t.app.inject({
      method: 'POST',
      url: '/build-tokens/redeem',
      payload: { token: issued.json().token },
    });
    expect(redeem.statusCode).toBe(401);
    expect(redeem.json()).toEqual({ error: 'BUILD_TOKEN_INVALID' });

    const { pool } = f.t.deps;
    const { rows: live } = await pool.query(
      'SELECT count(*)::int AS n FROM refresh_tokens WHERE user_id = $1 AND revoked_at IS NULL',
      [dev.id],
    );
    expect(live[0].n).toBe(0);
    const { rows } = await pool.query(`SELECT user_id, detail FROM audit_log WHERE action = 'session.revoke'`);
    expect(rows).toEqual([{ user_id: f.admin.id, detail: { targetUserId: dev.id, revoked: 1, editSessionsRevoked: 0, reason: 'user_disabled' } }]);
  });

  test('key fetched before disable cannot decrypt file encrypted with new active key', async () => {
    const f = await setup();
    const dev = await f.t.createUser('developer');
    const [projectId] = await memberOf(f, dev, 1);
    const { accessToken } = await f.t.loginAs(dev);
    const fetched = await f.t.app.inject({
      method: 'GET',
      url: `/projects/${projectId}/keys/active`,
      headers: bearer(accessToken),
    });
    expect(fetched.json().version).toBe(1);
    const oldKey = Buffer.from(fetched.json().key, 'base64');

    expect((await f.req('POST', `/admin/users/${dev.id}/disable`)).statusCode).toBe(200);

    const active = await f.t.deps.keyService.getActiveProjectKey(projectId!);
    expect(active.version).toBe(2);
    const data = encryptFile({
      key: active.key,
      projectId: projectId!,
      dekVersion: active.version,
      relPath: 'src/lib.rs',
      plaintext: Buffer.from('pub fn secret() {}'),
    });
    expect(() => decryptFile({ data, relPath: 'src/lib.rs', getKey: (_p, v) => (v === 1 ? oldKey : undefined) })).toThrow();
    expect(() => decryptFile({ data, relPath: 'src/lib.rs', getKey: () => oldKey })).toThrow();
    expect(decryptFile({ data, relPath: 'src/lib.rs', getKey: () => active.key }).plaintext.toString()).toBe(
      'pub fn secret() {}',
    );

    const refetch = await f.t.app.inject({
      method: 'GET',
      url: `/projects/${projectId}/keys/2`,
      headers: bearer(accessToken),
    });
    expect(refetch.statusCode).toBe(401);
  });

  test('cannot disable self', async () => {
    const f = await setup();
    const res = await f.req('POST', `/admin/users/${f.admin.id}/disable`);
    expect(res.statusCode).toBe(400);
    expect(res.json()).toEqual({ error: 'CANNOT_DISABLE_SELF' });
    expect((await f.t.deps.userService.get(f.admin.id)).disabledAt).toBeNull();
    expect((await f.req('GET', '/admin/users')).statusCode).toBe(200);

    const upper = await f.req('POST', `/admin/users/${f.admin.id.toUpperCase()}/disable`);
    expect(upper.statusCode).toBe(400);
    expect(upper.json()).toEqual({ error: 'CANNOT_DISABLE_SELF' });
    expect((await f.t.deps.userService.get(f.admin.id)).disabledAt).toBeNull();
    expect((await f.req('GET', '/admin/users')).statusCode).toBe(200);
  });

  test('adding a disabled user to a project returns 409 USER_DISABLED', async () => {
    const f = await setup();
    const dev = await f.t.createUser('developer');
    const projectId = await f.t.deps.projectService.create(projectName());
    expect((await f.req('POST', `/admin/users/${dev.id}/disable`)).statusCode).toBe(200);

    const res = await f.req('POST', `/admin/projects/${projectId}/members`, { userId: dev.id });
    expect(res.statusCode).toBe(409);
    expect(res.json()).toEqual({ error: 'USER_DISABLED' });
    expect(await f.t.deps.projectService.isMember(projectId, dev.id)).toBe(false);
  });

  test('addMember waits for an in-flight disable and then refuses the disabled user', async () => {
    const f = await setup();
    const dev = await f.t.createUser('developer');
    const { pool, projectService } = f.t.deps;
    const projectId = await projectService.create(projectName());
    const disabling = await pool.connect();
    try {
      await disabling.query('BEGIN');
      await disabling.query('UPDATE users SET disabled_at = now() WHERE id = $1', [dev.id]);

      let settled = false;
      const adding = projectService.addMember(projectId, dev.id).finally(() => {
        settled = true;
      });
      adding.catch(() => {});
      for (let i = 0; ; i++) {
        const { rows } = await pool.query<{ n: number }>(
          `SELECT count(*)::int AS n FROM pg_stat_activity
            WHERE datname = current_database() AND wait_event_type = 'Lock'`,
        );
        if (rows[0]!.n > 0) break;
        if (i > 200) throw new Error('addMember never waited on the disable');
        await new Promise((r) => setTimeout(r, 10));
      }
      await new Promise((r) => setTimeout(r, 50));
      expect(settled).toBe(false);

      await disabling.query('COMMIT');
      await expect(adding).rejects.toThrow(UserDisabledError);
    } finally {
      disabling.release();
    }
    expect(await projectService.isMember(projectId, dev.id)).toBe(false);
  });

  test('destroy is refused until the project is re-encrypted, or forced', async () => {
    const f = await setup();
    const dev = await f.t.createUser('developer');
    const [projectId] = await memberOf(f, dev, 1);
    const { accessToken } = await f.t.loginAs(dev);
    const destroy = (version: number, payload?: unknown) =>
      f.req('POST', `/admin/projects/${projectId}/keys/${version}/destroy`, payload);
    const complete = (version: number) =>
      f.t.app.inject({
        method: 'POST',
        url: `/projects/${projectId}/rekey-complete`,
        headers: bearer(accessToken),
        payload: { version },
      });

    expect((await f.req('POST', `/admin/projects/${projectId}/keys/rotate`)).statusCode).toBe(200);
    for (const payload of [undefined, {}, { force: false }]) {
      const refused = await destroy(1, payload);
      expect(refused.statusCode, JSON.stringify(payload)).toBe(409);
      expect(refused.json()).toEqual({ error: 'REKEY_REQUIRED' });
    }
    for (const payload of [{ force: 'true' }, { force: 1 }, { force: true, version: 1 }, { Force: true }, [], 'true']) {
      const bad = await destroy(1, payload);
      expect(bad.statusCode, JSON.stringify(payload)).toBeGreaterThanOrEqual(400);
      expect([400, 415]).toContain(bad.statusCode);
    }
    const { rows: kept } = await f.t.deps.pool.query('SELECT status, wrapped IS NOT NULL AS wrapped FROM data_keys WHERE version = 1');
    expect(kept).toEqual([{ status: 'readonly', wrapped: true }]);

    expect((await complete(2)).statusCode).toBe(204);
    expect((await destroy(1)).statusCode).toBe(204);

    expect((await f.req('POST', `/admin/projects/${projectId}/keys/rotate`)).statusCode).toBe(200);
    expect((await destroy(3, { force: true })).json()).toEqual({ error: 'KEY_ACTIVE' });
    expect((await destroy(2)).statusCode).toBe(409);
    expect((await destroy(2, { force: true })).statusCode).toBe(204);
    // Destroying a destroyed version stays a silent 204, also while re-encryption is required.
    expect((await destroy(2)).statusCode).toBe(204);

    const { rows } = await f.t.deps.pool.query(
      `SELECT user_id, project_id, result, ip, detail FROM audit_log WHERE action = 'dek.destroy' ORDER BY id`,
    );
    const base = { user_id: f.admin.id, project_id: projectId, ip: '127.0.0.1' };
    const refusedRow = (version: number, reason: string) => ({ ...base, result: 'denied', detail: { version, reason } });
    expect(rows).toEqual([
      refusedRow(1, 'rekey_required'),
      refusedRow(1, 'rekey_required'),
      refusedRow(1, 'rekey_required'),
      { ...base, result: 'ok', detail: { version: 1 } },
      refusedRow(3, 'active'),
      refusedRow(2, 'rekey_required'),
      { ...base, result: 'ok', detail: { version: 2, forced: true } },
    ]);
  });

  test('an admin session revocation and its audit row are one transaction', async () => {
    const f = await setup();
    const dev = await f.t.createUser('developer');
    const session = await f.t.loginAs(dev);
    const { pool } = f.t.deps;
    const epoch = async () => (await pool.query('SELECT session_epoch FROM users WHERE id = $1', [dev.id])).rows[0].session_epoch;
    const before = await epoch();

    await pool.query('ALTER TABLE audit_log RENAME TO audit_log_moved');
    expect((await f.req('POST', `/admin/users/${dev.id}/sessions/revoke`)).statusCode).toBe(500);
    await pool.query('ALTER TABLE audit_log_moved RENAME TO audit_log');
    expect(await epoch()).toBe(before);
    const me = await f.t.app.inject({ method: 'GET', url: '/me', headers: bearer(session.accessToken) });
    expect(me.statusCode).toBe(200);

    expect((await f.req('POST', `/admin/users/${dev.id}/sessions/revoke`)).statusCode).toBe(200);
    expect(await epoch()).not.toBe(before);
    expect(await writerOf(pool, `audit_log WHERE action = 'session.revoke'`)).toBe(
      await writerOf(pool, 'users WHERE id = $1', [dev.id]),
    );
  });

  test('destroy active key returns 409; destroy readonly then fetch returns 410', async () => {
    const f = await setup();
    const dev = await f.t.createUser('developer');
    const [projectId] = await memberOf(f, dev, 1);

    const rotated = await f.req('POST', `/admin/projects/${projectId}/keys/rotate`);
    expect(rotated.statusCode).toBe(200);
    expect(rotated.json()).toEqual({ version: 2 });
    expect(await f.t.deps.projectService.get(projectId!)).toMatchObject({ activeVersion: 2, rekeyRequired: true });

    const active = await f.req('POST', `/admin/projects/${projectId}/keys/2/destroy`);
    expect(active.statusCode).toBe(409);
    expect(active.json()).toEqual({ error: 'KEY_ACTIVE' });

    const destroyed = await f.req('POST', `/admin/projects/${projectId}/keys/1/destroy`, { force: true });
    expect(destroyed.statusCode).toBe(204);
    expect(destroyed.body).toBe('');

    const { accessToken } = await f.t.loginAs(dev);
    const fetch = await f.t.app.inject({ method: 'GET', url: `/projects/${projectId}/keys/1`, headers: bearer(accessToken) });
    expect(fetch.statusCode).toBe(410);
    expect(fetch.json()).toEqual({ error: 'KEY_DESTROYED' });

    expect((await f.req('POST', `/admin/projects/${projectId}/keys/9/destroy`)).statusCode).toBe(404);
    expect((await f.req('POST', `/admin/projects/${randomUUID()}/keys/rotate`)).statusCode).toBe(404);

    const { rows } = await f.t.deps.pool.query(
      `SELECT action, user_id, project_id, detail FROM audit_log WHERE action IN ('dek.rotate', 'dek.destroy') ORDER BY id`,
    );
    expect(rows).toEqual([
      { action: 'dek.rotate', user_id: f.admin.id, project_id: projectId, detail: { version: 2, reason: 'manual' } },
      { action: 'dek.destroy', user_id: f.admin.id, project_id: projectId, detail: { version: 2, reason: 'active' } },
      { action: 'dek.destroy', user_id: f.admin.id, project_id: projectId, detail: { version: 1, forced: true } },
    ]);
  });

  test('master-key rotate keeps all project keys readable', async () => {
    const f = await setup();
    const { keyService, pool } = f.t.deps;
    const a = await f.t.deps.projectService.create(projectName());
    const b = await f.t.deps.projectService.create(projectName());
    expect((await f.req('POST', `/admin/projects/${a}/keys/rotate`)).statusCode).toBe(200);
    const before = [...(await keyService.getReadableProjectKeys(a)), ...(await keyService.getReadableProjectKeys(b))];
    expect(before).toHaveLength(3);

    const res = await f.req('POST', '/admin/master-key/rotate');
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ rewrapped: 3 });

    const after = [...(await keyService.getReadableProjectKeys(a)), ...(await keyService.getReadableProjectKeys(b))];
    expect(after.map((k) => [k.version, k.status, k.key.toString('hex')])).toEqual(
      before.map((k) => [k.version, k.status, k.key.toString('hex')]),
    );
    const { rows } = await pool.query(
      'SELECT count(*) FILTER (WHERE retired_at IS NULL)::int AS current, count(*)::int AS total FROM master_keys',
    );
    expect(rows[0]).toEqual({ current: 1, total: 2 });
    const { rows: audit } = await pool.query(
      `SELECT user_id, ip, detail, detail::text AS raw FROM audit_log WHERE action = 'master_key.rotate'`,
    );
    const { rows: current } = await pool.query('SELECT id FROM master_keys WHERE retired_at IS NULL');
    expect(audit).toEqual([
      {
        user_id: f.admin.id,
        ip: '127.0.0.1',
        detail: { masterKeyId: current[0].id, rewrapped: 3, nameKeysRewrapped: 2, via: 'admin' },
        raw: expect.any(String),
      },
    ]);
    for (const k of after) {
      expect(audit[0].raw).not.toContain(k.key.toString('hex'));
      expect(audit[0].raw).not.toContain(k.key.toString('base64'));
    }
  });

  test('root-key rewrap reseals TOTP secrets so the previous root key can be dropped', async () => {
    const rootA = { id: 'root-a', key: randomBytes(32) };
    const rootB = { id: 'root-b', key: randomBytes(32) };
    const f = await setup({ keys: new EnvKeyProvider(rootA) });
    const dev = await f.t.createUser('developer');
    const [projectId] = await memberOf(f, dev, 1);
    const original = await f.t.deps.keyService.getReadableProjectKeys(projectId!);
    const { links, pool } = f.t.deps;
    const { url } = await withTx(pool, (c) => links.issue(c, dev.id, 'totp_reset', { userId: f.admin.id }));
    const pendingLinkId = (await links.findActive(url.slice(url.lastIndexOf('/') + 1)))!.id;
    await withTx(pool, (c) => links.setPendingTotp(c, pendingLinkId, 'JBSWY3DPEHPK3PXP'));

    const opened: Array<{ deps: AppDeps; app: FastifyInstance }> = [];
    const open = async (keys: EnvKeyProvider) => {
      const deps = await createDeps(f.t.deps.config, keys, { notifier: new MemoryNotifier() });
      const app = await buildApp(deps, { logger: false });
      opened.push({ deps, app });
      return { deps, app };
    };
    const login = async (app: FastifyInstance, user: TestUser) => {
      await f.t.deps.pool.query('UPDATE users SET totp_last_step = 0 WHERE id = $1', [user.id]);
      return app.inject({
        method: 'POST',
        url: '/auth/login',
        payload: { email: user.email, password: user.password, totp: totpCode(user.totpSecret) },
      });
    };

    try {
      const rotated = await open(new EnvKeyProvider(rootB, rootA));
      const adminLogin = await login(rotated.app, f.admin);
      expect(adminLogin.statusCode).toBe(200);
      const res = await rotated.app.inject({
        method: 'POST',
        url: '/admin/root-key/rewrap',
        headers: bearer(adminLogin.json<TokenPair>().accessToken),
      });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ rewrapped: 1, resealed: 2, resealedPending: 1 });
      const again = await rotated.app.inject({
        method: 'POST',
        url: '/admin/root-key/rewrap',
        headers: bearer(adminLogin.json<TokenPair>().accessToken),
      });
      expect(again.statusCode).toBe(200);
      expect(again.json()).toEqual({ rewrapped: 0, resealed: 0, resealedPending: 0 });

      const onlyB = await open(new EnvKeyProvider(rootB));
      for (const user of [dev, f.admin]) {
        expect((await login(onlyB.app, user)).statusCode, user.email).toBe(200);
      }
      const reloaded = await onlyB.deps.keyService.getReadableProjectKeys(projectId!);
      expect(reloaded.map((k) => k.key.toString('hex'))).toEqual(original.map((k) => k.key.toString('hex')));
      expect(await withTx(pool, (c) => onlyB.deps.links.openPendingTotp(c, pendingLinkId))).toBe('JBSWY3DPEHPK3PXP');

      const { rows } = await f.t.deps.pool.query(
        `SELECT user_id, detail FROM audit_log WHERE action = 'root_key.rewrap' ORDER BY id`,
      );
      // One row for each step: each reseals in its own transaction.
      expect(rows.map((r) => r.detail)).toEqual([
        { rewrapped: 1 },
        { resealed: 2 },
        { resealedPending: 1 },
        { rewrapped: 0 },
        { resealed: 0 },
        { resealedPending: 0 },
      ]);
      expect(new Set(rows.map((r) => r.user_id))).toEqual(new Set([f.admin.id]));
    } finally {
      for (const o of opened) {
        await o.app.close();
        await o.deps.pool.end();
      }
    }
  });

  test('a TOTP reset and an invite paused at the QR step finish over HTTP after the root key rotates', async () => {
    const rootA = { id: 'root-a', key: randomBytes(32) };
    const rootB = { id: 'root-b', key: randomBytes(32) };
    const f = await setup({ keys: new EnvKeyProvider(rootA) });
    const stepOf = (body: string): string => /name="step" value="([^"]+)"/.exec(body)?.[1] ?? '';
    const keyOf = (body: string): string => (/<code>([A-Z2-7 ]+)<\/code>/.exec(body)?.[1] ?? '').replaceAll(' ', '');
    const tokenOf = (url: string): string => new URL(url).pathname.split('/')[2]!;
    const postLink = (app: FastifyInstance, token: string, path: string, fields: Record<string, string>) =>
      app.inject({
        method: 'POST',
        url: `/links/${token}/${path}`,
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        payload: new URLSearchParams(fields).toString(),
      });
    const login = async (app: FastifyInstance, id: string, email: string, password: string, secret: string) => {
      await f.t.deps.pool.query('UPDATE users SET totp_last_step = 0 WHERE id = $1', [id]);
      return app.inject({ method: 'POST', url: '/auth/login', payload: { email, password, totp: totpCode(secret) } });
    };

    // Both flows reach the QR page under root-a, so each link holds a pending TOTP secret.
    const dev = await f.t.createUser('developer');
    const reset = await f.req('POST', `/admin/users/${dev.id}/totp/reset`);
    expect(reset.statusCode, reset.body).toBe(200);
    const resetToken = tokenOf(reset.json<{ url: string }>().url);
    const resetQr = await postLink(f.t.app, resetToken, 'totp/verify', { password: dev.password });
    expect(resetQr.statusCode, resetQr.body).toBe(200);
    const devKey = keyOf(resetQr.body);

    const invited = await f.req('POST', '/admin/users', { email: 'rotated@test.local', role: 'developer' });
    expect(invited.statusCode, invited.body).toBe(201);
    const { id: inviteeId, inviteUrl } = invited.json<{ id: string; inviteUrl: string }>();
    const inviteToken = tokenOf(inviteUrl);
    expect((await f.t.app.inject({ method: 'GET', url: `/links/${inviteToken}` })).statusCode).toBe(200);
    await f.t.deps.mail.idle();
    const code = /확인 코드: (\d{6})/.exec(f.t.mail.sent.at(-1)!.text)?.[1] ?? '';
    const form = await postLink(f.t.app, inviteToken, 'invite/verify', { code });
    expect(form.statusCode, form.body).toBe(200);
    const inviteStep = stepOf(form.body);
    const inviteQr = await postLink(f.t.app, inviteToken, 'invite/password', {
      step: inviteStep,
      password: NEW_PASSWORD,
      confirm: NEW_PASSWORD,
    });
    expect(inviteQr.statusCode, inviteQr.body).toBe(200);
    const inviteeKey = keyOf(inviteQr.body);

    const opened: Array<{ deps: AppDeps; app: FastifyInstance }> = [];
    const open = async (keys: EnvKeyProvider) => {
      const deps = await createDeps(f.t.deps.config, keys, { notifier: new MemoryNotifier() });
      const app = await buildApp(deps, { logger: false });
      opened.push({ deps, app });
      return { deps, app };
    };
    try {
      const rotated = await open(new EnvKeyProvider(rootB, rootA));
      const adminLogin = await login(rotated.app, f.admin.id, f.admin.email, f.admin.password, f.admin.totpSecret);
      expect(adminLogin.statusCode).toBe(200);
      const rewrap = await rotated.app.inject({
        method: 'POST',
        url: '/admin/root-key/rewrap',
        headers: bearer(adminLogin.json<TokenPair>().accessToken),
      });
      expect(rewrap.statusCode, rewrap.body).toBe(200);
      expect(rewrap.json()).toEqual({ rewrapped: 1, resealed: 1, resealedPending: 2 });

      const onlyB = await open(new EnvKeyProvider(rootB));
      const resetDone = await postLink(onlyB.app, resetToken, 'totp/complete', {
        step: stepOf(resetQr.body),
        code: totpCode(devKey),
      });
      expect(resetDone.statusCode, resetDone.body).toBe(200);
      const inviteDone = await postLink(onlyB.app, inviteToken, 'invite/complete', {
        step: inviteStep,
        code: totpCode(inviteeKey),
      });
      expect(inviteDone.statusCode, inviteDone.body).toBe(200);

      expect((await login(onlyB.app, dev.id, dev.email, dev.password, devKey)).statusCode).toBe(200);
      const invitee = await login(onlyB.app, inviteeId, 'rotated@test.local', NEW_PASSWORD, inviteeKey);
      expect(invitee.statusCode, invitee.body).toBe(200);
    } finally {
      for (const o of opened) {
        await o.app.close();
        await o.deps.mail.idle();
        await o.deps.pool.end();
      }
    }
  });

  test('audit endpoint lists dek.rotate and user.disable entries without key material', async () => {
    const f = await setup();
    const dev = await f.t.createUser('developer');
    const [projectId] = await memberOf(f, dev, 1);
    const { accessToken } = await f.t.loginAs(dev);
    const fetched = await f.t.app.inject({
      method: 'GET',
      url: `/projects/${projectId}/keys/active`,
      headers: bearer(accessToken),
    });
    const oldKey = fetched.json().key as string;
    expect((await f.req('POST', `/admin/users/${dev.id}/disable`)).statusCode).toBe(200);
    const newKey = (await f.t.deps.keyService.getActiveProjectKey(projectId!)).key.toString('base64');

    const res = await f.req('GET', '/admin/audit');
    expect(res.statusCode).toBe(200);
    const entries = res.json<Array<{ id: string; at: string; action: string; detail: Record<string, unknown> }>>();
    const ids = entries.map((e) => Number(e.id));
    expect(ids).toEqual([...ids].sort((x, y) => y - x));
    expect(entries.slice(0, 3).map((e) => e.action)).toEqual(['session.revoke', 'user.disable', 'dek.rotate']);
    expect(entries.find((e) => e.action === 'dek.rotate')).toMatchObject({
      userId: f.admin.id,
      projectId,
      result: 'ok',
      detail: { version: 2, reason: 'user_disabled', memberId: dev.id },
    });
    expect(entries.find((e) => e.action === 'user.disable')).toMatchObject({
      userId: f.admin.id,
      detail: { targetUserId: dev.id, rotatedProjects: [projectId] },
    });
    expect(res.body).not.toContain(oldKey);
    expect(res.body).not.toContain(newKey);

    const limited = await f.req('GET', '/admin/audit?limit=2');
    expect(limited.json().map((e: { id: string }) => e.id)).toEqual(entries.slice(0, 2).map((e) => e.id));
    const future = new Date(Date.now() + 60_000).toISOString();
    expect((await f.req('GET', `/admin/audit?since=${encodeURIComponent(future)}`)).json()).toEqual([]);
    const since = encodeURIComponent(entries[2]!.at);
    const recent = (await f.req('GET', `/admin/audit?since=${since}&limit=1000`)).json();
    expect(recent.length).toBeGreaterThanOrEqual(3);
    expect(recent.every((e: { at: string }) => e.at >= entries[2]!.at)).toBe(true);
  });

  test('audit query is validated', async () => {
    const f = await setup();
    const bad = [
      'limit=0',
      'limit=1001',
      'limit=abc',
      'limit=1.5',
      'limit=-1',
      'since=yesterday',
      'since=2026-13-01T00:00:00Z',
      'before=',
      'before=0',
      'before=-1',
      'before=1.5',
      'before=abc',
      'before=9223372036854775808',
      'before=99999999999999999999',
      'before=1&before=2',
      'action=',
      'action=Login',
      'action=login%00',
      "action=login'--",
      `action=${'a'.repeat(65)}`,
    ];
    for (const q of bad) {
      const res = await f.req('GET', `/admin/audit?${q}`);
      expect(res.statusCode, q).toBe(400);
      expect(res.json().error).toBe('BAD_REQUEST');
    }
    expect((await f.req('GET', '/admin/audit?limit=1000&since=2026-01-01T00:00:00.000Z')).statusCode).toBe(200);
  });

  test('audit pages with before, filters by action and refuses an unknown id', async () => {
    const f = await setup();
    const projectId = await f.t.deps.projectService.create(projectName());
    for (let i = 0; i < 3; i++) {
      expect((await f.req('POST', `/admin/projects/${projectId}/keys/rotate`)).statusCode).toBe(200);
    }
    type Entry = { id: string; action: string; detail: { version?: number } };
    const page = async (q: string): Promise<Entry[]> => {
      const res = await f.req('GET', `/admin/audit?${q}`);
      expect(res.statusCode, q).toBe(200);
      return res.json<Entry[]>();
    };
    const all = await page('limit=1000');
    const paged: Entry[] = [];
    let q = 'limit=2';
    for (let entries = await page(q); entries.length > 0 && paged.length <= all.length; entries = await page(q)) {
      paged.push(...entries);
      q = `limit=2&before=${entries.at(-1)!.id}`;
    }
    expect(paged).toEqual(all);

    const rotations = await page('action=dek.rotate&limit=2');
    expect(rotations.map((e) => [e.action, e.detail.version])).toEqual([['dek.rotate', 4], ['dek.rotate', 3]]);
    const older = await page(`action=dek.rotate&limit=2&before=${rotations[1]!.id}`);
    expect(older.map((e) => e.detail.version)).toEqual([2]);
    expect(await page('action=no.such')).toEqual([]);

    const unknown = await f.req('GET', '/admin/audit?before=9223372036854775807');
    expect(unknown.statusCode).toBe(400);
    expect(unknown.json()).toEqual({ error: 'BAD_REQUEST', message: 'before: no such audit id' });
  });

  test('sessions revoke ends every session of the user', async () => {
    const f = await setup();
    const dev = await f.t.createUser('developer');
    const first = await f.t.loginAs(dev);
    await f.t.loginAs(dev);

    const res = await f.req('POST', `/admin/users/${dev.id}/sessions/revoke`);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ revoked: 2 });
    const refresh = await f.t.app.inject({ method: 'POST', url: '/auth/refresh', payload: { refreshToken: first.refreshToken } });
    expect(refresh.statusCode).toBe(401);
    expect((await f.t.deps.userService.get(dev.id)).disabledAt).toBeNull();

    expect((await f.req('POST', `/admin/users/${randomUUID()}/sessions/revoke`)).statusCode).toBe(404);
    expect((await f.req('POST', `/admin/users/${randomUUID()}/disable`)).statusCode).toBe(404);

    const { rows } = await f.t.deps.pool.query(`SELECT user_id, detail FROM audit_log WHERE action = 'session.revoke'`);
    expect(rows).toEqual([{ user_id: f.admin.id, detail: { targetUserId: dev.id, revoked: 2, editSessionsRevoked: 0, reason: 'admin' } }]);
  });

  test('project create and membership changes', async () => {
    const f = await setup();
    const dev = await f.t.createUser('developer');
    const created = await f.req('POST', '/admin/projects', { name: 'alpha' });
    expect(created.statusCode).toBe(201);
    const { id } = created.json<{ id: string }>();
    expect(await f.t.deps.projectService.get(id)).toEqual({ id, name: 'alpha', rekeyRequired: false, activeVersion: 1 });

    const added = await f.req('POST', `/admin/projects/${id}/members`, { userId: dev.id });
    expect(added.statusCode).toBe(204);
    expect(await f.t.deps.projectService.isMember(id, dev.id)).toBe(true);
    expect((await f.req('POST', `/admin/projects/${randomUUID()}/members`, { userId: dev.id })).statusCode).toBe(404);
    expect((await f.req('POST', `/admin/projects/${id}/members`, { userId: randomUUID() })).statusCode).toBe(404);

    const removed = await f.req('DELETE', `/admin/projects/${id}/members/${dev.id}`);
    expect(removed.statusCode).toBe(200);
    expect(removed.json()).toEqual({ newVersion: 2 });
    expect(await f.t.deps.projectService.get(id)).toMatchObject({ rekeyRequired: true, activeVersion: 2 });
    expect((await f.req('DELETE', `/admin/projects/${id}/members/${dev.id}`)).statusCode).toBe(404);

    const { rows } = await f.t.deps.pool.query(
      `SELECT action, user_id FROM audit_log WHERE action IN ('project.create', 'member.add', 'member.remove') ORDER BY id`,
    );
    expect(rows).toEqual([
      { action: 'project.create', user_id: f.admin.id },
      { action: 'member.add', user_id: f.admin.id },
      { action: 'member.remove', user_id: f.admin.id },
    ]);
  });

  test('duplicate email and project name return 409', async () => {
    const f = await setup();
    const user = await f.req('POST', '/admin/users', { email: f.admin.email.toUpperCase(), role: 'developer' });
    expect(user.statusCode).toBe(409);
    expect(user.json()).toEqual({ error: 'EMAIL_TAKEN' });

    expect((await f.req('POST', '/admin/projects', { name: 'alpha' })).statusCode).toBe(201);
    const project = await f.req('POST', '/admin/projects', { name: 'alpha' });
    expect(project.statusCode).toBe(409);
    expect(project.json()).toEqual({ error: 'PROJECT_EXISTS' });
    const { rows } = await f.t.deps.pool.query('SELECT count(*)::int AS n FROM projects');
    expect(rows[0].n).toBe(1);
  });

  test('malformed params and bodies return 400 before any change', async () => {
    const f = await setup();
    const projectId = await f.t.deps.projectService.create(projectName());
    const uid = f.admin.id;
    const cases: Array<{ method: Method; url: string; payload?: unknown }> = [
      { method: 'POST', url: '/admin/users', payload: { email: 'a@test.local', password: NEW_PASSWORD, role: 'developer' } },
      { method: 'POST', url: '/admin/users', payload: { email: 'a@test.local', role: 'owner' } },
      { method: 'POST', url: '/admin/users', payload: { email: 'not-an-email', role: 'developer' } },
      { method: 'POST', url: '/admin/users', payload: { role: 'developer' } },
      { method: 'POST', url: '/admin/users/not-a-uuid/disable' },
      { method: 'POST', url: '/admin/users/not-a-uuid/invite' },
      { method: 'POST', url: "/admin/users/1'%3B--/sessions/revoke" },
      { method: 'POST', url: '/admin/users/not-a-uuid/totp/reset' },
      { method: 'POST', url: '/admin/users/not-a-uuid/password/reset' },
      { method: 'POST', url: '/admin/users/not-a-uuid/enable' },
      { method: 'POST', url: '/admin/users/not-a-uuid/unlock' },
      { method: 'GET', url: '/admin/projects/nope/members' },
      { method: 'POST', url: '/admin/projects', payload: { name: '' } },
      { method: 'POST', url: '/admin/projects', payload: {} },
      { method: 'POST', url: `/admin/projects/${projectId}/members`, payload: { userId: 'nope' } },
      { method: 'POST', url: '/admin/projects/nope/members', payload: { userId: uid } },
      { method: 'DELETE', url: `/admin/projects/${projectId}/members/nope` },
      { method: 'POST', url: '/admin/projects/nope/keys/rotate' },
      { method: 'POST', url: `/admin/projects/${projectId}/keys/0/destroy` },
      { method: 'POST', url: `/admin/projects/${projectId}/keys/1.5/destroy` },
      { method: 'POST', url: `/admin/projects/${projectId}/keys/2147483648/destroy` },
    ];
    for (const c of cases) {
      const res = await f.req(c.method, c.url, c.payload);
      expect(res.statusCode, `${c.method} ${c.url} ${JSON.stringify(c.payload)}`).toBe(400);
      expect(res.json().error).toBe('BAD_REQUEST');
    }
    const { rows } = await f.t.deps.pool.query(
      `SELECT (SELECT count(*)::int FROM users) AS users, (SELECT count(*)::int FROM projects) AS projects,
              (SELECT count(*)::int FROM data_keys) AS keys, (SELECT count(*)::int FROM account_links) AS links`,
    );
    expect(rows[0]).toEqual({ users: 1, projects: 1, keys: 1, links: 0 });
  });
});
