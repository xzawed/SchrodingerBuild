import { randomBytes, randomUUID } from 'node:crypto';
import { SignJWT } from 'jose';
import { afterEach, describe, expect, test } from 'vitest';
import { deriveSubkey, EnvKeyProvider } from '../src/keys/key-provider.js';
import { createTestApp, waitForLockWait, type TestApp, type TestUser } from './helpers/app.js';

const bearer = (token: string) => ({ authorization: `Bearer ${token}` });

describe('HTTP session epoch', () => {
  let t: TestApp | undefined;

  afterEach(async () => {
    await t?.drop();
    t = undefined;
  });

  interface Fixture {
    t: TestApp;
    keys: EnvKeyProvider;
    projectId: string;
    member: TestUser;
    adminToken: string;
  }

  async function setup(): Promise<Fixture> {
    const keys = new EnvKeyProvider({ id: 'test-root', key: randomBytes(32) });
    t = await createTestApp({ keys });
    const member = await t.createUser('developer');
    const projectId = await t.deps.projectService.create(`p-${randomBytes(4).toString('hex')}`);
    await t.deps.projectService.addMember(projectId, member.id);
    const admin = await t.loginAs(await t.createUser('admin'));
    return { t, keys, projectId, member, adminToken: admin.accessToken };
  }

  const me = (f: Fixture, accessToken: string) =>
    f.t.app.inject({ method: 'GET', url: '/me', headers: bearer(accessToken) });

  const adminPost = (f: Fixture, url: string) =>
    f.t.app.inject({ method: 'POST', url, headers: bearer(f.adminToken) });

  const revoke = async (f: Fixture) =>
    expect((await adminPost(f, `/admin/users/${f.member.id}/sessions/revoke`)).statusCode).toBe(200);

  const issueRaw = (f: Fixture, accessToken: string) =>
    f.t.app.inject({
      method: 'POST',
      url: `/projects/${f.projectId}/edit-sessions`,
      headers: bearer(accessToken),
      payload: { cloneId: randomUUID() },
    });

  async function liveSessions(f: Fixture): Promise<number> {
    const { rows } = await f.t.deps.pool.query<{ n: number }>(
      'SELECT count(*)::int AS n FROM edit_sessions WHERE user_id = $1 AND revoked_at IS NULL',
      [f.member.id],
    );
    return rows[0]!.n;
  }

  test('an access token issued before sessions/revoke is refused', async () => {
    const f = await setup();
    const { accessToken } = await f.t.loginAs(f.member);
    expect((await me(f, accessToken)).statusCode).toBe(200);

    await revoke(f);

    const refused = await me(f, accessToken);
    expect(refused.statusCode).toBe(401);
    expect(refused.json()).toEqual({ error: 'INVALID_TOKEN' });
    const fresh = await f.t.loginAs(f.member);
    expect((await me(f, fresh.accessToken)).statusCode).toBe(200);
  });

  test('a refreshed access token carries the current epoch', async () => {
    const f = await setup();
    await revoke(f);
    const { refreshToken } = await f.t.loginAs(f.member);

    const refreshed = await f.t.app.inject({ method: 'POST', url: '/auth/refresh', payload: { refreshToken } });

    expect(refreshed.statusCode).toBe(200);
    expect((await me(f, refreshed.json<{ accessToken: string }>().accessToken)).statusCode).toBe(200);
  });

  test('an access token issued before a password reset cannot open an edit session', async () => {
    const f = await setup();
    const { accessToken } = await f.t.loginAs(f.member);
    expect((await adminPost(f, `/admin/users/${f.member.id}/password/reset`)).statusCode).toBe(200);

    const res = await issueRaw(f, accessToken);

    expect(res.statusCode).toBe(401);
    expect(res.json()).toEqual({ error: 'INVALID_TOKEN' });
    expect(await liveSessions(f)).toBe(0);
  });

  test('logging out one refresh family leaves the other access tokens valid', async () => {
    const f = await setup();
    const a = await f.t.loginAs(f.member);
    const b = await f.t.loginAs(f.member);

    const out = await f.t.app.inject({ method: 'POST', url: '/auth/logout', payload: { refreshToken: a.refreshToken } });

    expect(out.statusCode).toBe(204);
    expect((await me(f, b.accessToken)).statusCode).toBe(200);
  });

  test('a signed token whose sep claim is missing or malformed is refused', async () => {
    const f = await setup();
    const iat = Math.floor(Date.now() / 1000);
    const signed = (claims: Record<string, unknown>) =>
      new SignJWT({ role: 'developer', lat: iat, ...claims })
        .setProtectedHeader({ alg: 'HS256' })
        .setSubject(f.member.id)
        .setIssuedAt(iat)
        .setExpirationTime(iat + 900)
        .sign(deriveSubkey(f.keys.current(), 'access-token-v1'));
    // The member's epoch is still 0, so only the claim itself can make the difference.
    expect((await me(f, await signed({ sep: 0 }))).statusCode).toBe(200);

    for (const claims of [{}, { sep: null }, { sep: '0' }, { sep: -1 }, { sep: 0.5 }]) {
      const refused = await me(f, await signed(claims));
      expect(refused.statusCode, JSON.stringify(claims)).toBe(401);
      expect(refused.json()).toEqual({ error: 'INVALID_TOKEN' });
    }
  });

  test('a token from before a disable stays refused after the user is enabled again', async () => {
    const f = await setup();
    const { accessToken } = await f.t.loginAs(f.member);
    expect((await adminPost(f, `/admin/users/${f.member.id}/disable`)).statusCode).toBe(200);
    expect((await adminPost(f, `/admin/users/${f.member.id}/enable`)).statusCode).toBe(204);

    const refused = await me(f, accessToken);

    expect(refused.statusCode).toBe(401);
    expect(refused.json()).toEqual({ error: 'INVALID_TOKEN' });
  });

  async function waitForSessionLockWaiters(f: Fixture, n: number): Promise<void> {
    for (let i = 0; ; i++) {
      const { rows } = await f.t.deps.pool.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM pg_stat_activity
          WHERE datname = current_database() AND wait_event_type = 'Lock' AND position('refresh-user:' in query) > 0`,
      );
      if (rows[0]!.n >= n) return;
      if (i > 500) throw new Error(`fewer than ${n} backends waited on the sessions lock`);
      await new Promise((r) => setTimeout(r, 10));
    }
  }

  test('a refresh that commits while a revoke waits yields an access token the revoke ends', async () => {
    const f = await setup();
    const pair = await f.t.loginAs(f.member);
    const hold = await f.t.deps.pool.connect();
    let refreshing: ReturnType<typeof issueRaw> | undefined;
    let revoking: Promise<unknown> | undefined;
    try {
      await hold.query('BEGIN');
      await hold.query(`SELECT pg_advisory_xact_lock(hashtextextended('refresh-user:' || $1, 0))`, [f.member.id]);
      refreshing = f.t.app.inject({ method: 'POST', url: '/auth/refresh', payload: { refreshToken: pair.refreshToken } });
      await waitForSessionLockWaiters(f, 1);
      // The revoke bumps the epoch (uncommitted) and then queues behind the refresh on the same lock.
      revoking = revoke(f);
      await waitForSessionLockWaiters(f, 2);
      await hold.query('COMMIT');
    } catch (err) {
      await hold.query('ROLLBACK');
      throw err;
    } finally {
      hold.release();
    }

    const refreshed = await refreshing;
    await revoking;
    expect(refreshed.statusCode).toBe(200);
    const tokens = refreshed.json<{ accessToken: string; refreshToken: string }>();
    expect((await me(f, tokens.accessToken)).json()).toEqual({ error: 'INVALID_TOKEN' });
    const again = await f.t.app.inject({ method: 'POST', url: '/auth/refresh', payload: { refreshToken: tokens.refreshToken } });
    expect(again.statusCode).toBe(401);
  });

  test('a build token issued before sessions/revoke cannot be redeemed', async () => {
    const f = await setup();
    const { accessToken } = await f.t.loginAs(f.member);
    const issued = await f.t.app.inject({
      method: 'POST',
      url: `/projects/${f.projectId}/build-tokens`,
      headers: bearer(accessToken),
    });
    expect(issued.statusCode).toBe(201);
    await revoke(f);

    const res = await f.t.app.inject({
      method: 'POST',
      url: '/build-tokens/redeem',
      payload: { token: issued.json<{ token: string }>().token },
    });

    expect(res.statusCode).toBe(401);
    expect(res.json()).toEqual({ error: 'BUILD_TOKEN_INVALID' });
    const { rows } = await f.t.deps.pool.query(
      `SELECT result, detail FROM audit_log WHERE action = 'build_token.redeem' AND user_id = $1`,
      [f.member.id],
    );
    expect(rows).toEqual([{ result: 'denied', detail: { reason: 'sessions_revoked' } }]);
  });

  const issueBuildToken = async (f: Fixture, accessToken: string): Promise<string> => {
    const issued = await f.t.app.inject({
      method: 'POST',
      url: `/projects/${f.projectId}/build-tokens`,
      headers: bearer(accessToken),
    });
    expect(issued.statusCode).toBe(201);
    return issued.json<{ token: string }>().token;
  };

  const redeemBuildToken = (f: Fixture, token: string) =>
    f.t.app.inject({ method: 'POST', url: '/build-tokens/redeem', payload: { token } });

  test('a revocation that commits between redeem and the key read still keeps the keys', async () => {
    const f = await setup();
    const { accessToken } = await f.t.loginAs(f.member);
    const token = await issueBuildToken(f, accessToken);
    const keyService = f.t.deps.keyService;
    const readKeys = keyService.getReadableProjectKeys.bind(keyService);
    // The token is used and its transaction has committed; the revocation lands before any key leaves.
    keyService.getReadableProjectKeys = async (projectId: string) => {
      await revoke(f);
      return readKeys(projectId);
    };

    const res = await redeemBuildToken(f, token);

    expect(res.statusCode).toBe(401);
    expect(res.json()).toEqual({ error: 'BUILD_TOKEN_INVALID' });
    const { rows } = await f.t.deps.pool.query(
      `SELECT result, detail FROM audit_log WHERE action = 'build_token.redeem' AND user_id = $1`,
      [f.member.id],
    );
    expect(rows).toEqual([{ result: 'denied', detail: { reason: 'sessions_revoked' } }]);
  });

  test('a build token issued after a revocation and a new login is redeemed', async () => {
    const f = await setup();
    await f.t.loginAs(f.member);
    await revoke(f);
    const { accessToken } = await f.t.loginAs(f.member);

    const res = await redeemBuildToken(f, await issueBuildToken(f, accessToken));

    expect(res.statusCode).toBe(200);
    expect(res.json<{ projectId: string }>().projectId).toBe(f.projectId);
  });

  test('a revocation between a run redeem and the key read sends no artifact key and zeroes the DEKs', async () => {
    const f = await setup();
    const { accessToken } = await f.t.loginAs(f.member);
    const issued = await f.t.app.inject({
      method: 'POST',
      url: `/projects/${f.projectId}/build-tokens`,
      headers: bearer(accessToken),
      payload: { purpose: 'run' },
    });
    expect(issued.statusCode).toBe(201);
    const keyService = f.t.deps.keyService;
    const readKeys = keyService.getReadableProjectKeys.bind(keyService);
    const handedOut: Buffer[] = [];
    // The token is used and its transaction has committed; the revocation lands before any key leaves.
    keyService.getReadableProjectKeys = async (projectId: string) => {
      await revoke(f);
      const keys = await readKeys(projectId);
      handedOut.push(...keys.map((k) => k.key));
      return keys;
    };

    const res = await redeemBuildToken(f, issued.json<{ token: string }>().token);

    expect(res.statusCode).toBe(401);
    expect(res.json()).toEqual({ error: 'BUILD_TOKEN_INVALID' });
    expect(handedOut.length).toBeGreaterThan(0);
    for (const key of handedOut) expect(key.every((b) => b === 0)).toBe(true);
    const { rows } = await f.t.deps.pool.query(
      `SELECT result, detail FROM audit_log WHERE action = 'build_token.redeem' AND user_id = $1`,
      [f.member.id],
    );
    expect(rows).toEqual([{ result: 'denied', detail: { reason: 'sessions_revoked' } }]);
  });

  test('a run token issued before sessions/revoke cannot be redeemed', async () => {
    const f = await setup();
    const { accessToken } = await f.t.loginAs(f.member);
    const issued = await f.t.app.inject({
      method: 'POST',
      url: `/projects/${f.projectId}/build-tokens`,
      headers: bearer(accessToken),
      payload: { purpose: 'run' },
    });
    expect(issued.statusCode).toBe(201);
    const stored = await f.t.deps.pool.query('SELECT purpose FROM build_tokens');
    expect(stored.rows).toEqual([{ purpose: 'run' }]);
    await revoke(f);

    const res = await redeemBuildToken(f, issued.json<{ token: string }>().token);

    expect(res.statusCode).toBe(401);
    expect(res.json()).toEqual({ error: 'BUILD_TOKEN_INVALID' });
    const { rows } = await f.t.deps.pool.query(
      `SELECT result, detail FROM audit_log WHERE action = 'build_token.redeem' AND user_id = $1`,
      [f.member.id],
    );
    expect(rows).toEqual([{ result: 'denied', detail: { reason: 'sessions_revoked' } }]);
  });

  test('a revoke that commits while an edit session is issued leaves no live session', async () => {
    const f = await setup();
    const { accessToken } = await f.t.loginAs(f.member);
    const hold = await f.t.deps.pool.connect();
    let pending: ReturnType<typeof issueRaw> | undefined;
    try {
      await hold.query('BEGIN');
      await hold.query('UPDATE users SET session_epoch = session_epoch + 1 WHERE id = $1', [f.member.id]);
      pending = issueRaw(f, accessToken);
      await waitForLockWait(f.t, 'FOR SHARE');
      await hold.query('COMMIT');
    } catch (err) {
      await hold.query('ROLLBACK');
      throw err;
    } finally {
      hold.release();
    }

    const res = await pending;
    expect(res.statusCode).toBe(401);
    expect(res.json()).toEqual({ error: 'INVALID_TOKEN' });
    expect(await liveSessions(f)).toBe(0);
    const { rows } = await f.t.deps.pool.query(
      `SELECT result, detail FROM audit_log WHERE action = 'edit_session.issue' AND user_id = $1`,
      [f.member.id],
    );
    expect(rows).toEqual([{ result: 'denied', detail: { reason: 'sessions_revoked' } }]);
  });
});
