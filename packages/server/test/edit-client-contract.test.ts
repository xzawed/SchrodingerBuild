import { randomBytes, randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { ApiError, ServerClient, SessionMonitor, type EndReason } from '@sbuild/edit-client';
import { afterEach, describe, expect, test } from 'vitest';
import { createTestApp, totpCode, type TestApp, type TestUser } from './helpers/app.js';

describe('edit-client against the real server', () => {
  let t: TestApp | undefined;

  afterEach(async () => {
    await t?.drop();
    t = undefined;
  });

  interface Fixture {
    t: TestApp;
    client: ServerClient;
    baseUrl: string;
    projectId: string;
    member: TestUser;
  }

  async function setup(): Promise<Fixture> {
    t = await createTestApp();
    const member = await t.createUser('developer');
    const projectId = await t.deps.projectService.create(`p-${randomBytes(4).toString('hex')}`);
    await t.deps.projectService.addMember(projectId, member.id);
    await t.app.listen({ port: 0, host: '127.0.0.1' });
    const baseUrl = `http://127.0.0.1:${(t.app.server.address() as AddressInfo).port}`;
    return { t, client: new ServerClient(baseUrl), baseUrl, projectId, member };
  }

  async function loginAndIssue(f: Fixture) {
    const login = await f.client.login(f.member.email, f.member.password, totpCode(f.member.totpSecret));
    const issued = await f.client.issueEditSession(login.accessToken, f.projectId, randomUUID());
    await f.client.logout(login.refreshToken);
    return { login, issued };
  }

  test('login → issue → heartbeat → keys → keyVersion → end over real HTTP', async () => {
    const f = await setup();
    const { issued } = await loginAndIssue(f);
    expect(issued.dek.version).toBe(1);
    expect(issued.dek.key).toHaveLength(32);
    expect(issued.nameKey).toHaveLength(32);
    expect(issued.expiresInSec).toBeGreaterThan(0);

    const hb = await f.client.heartbeat(issued.token);
    expect(hb.activeVersion).toBe(1);
    expect(hb.rekeyRequired).toBe(false);
    expect(hb.expiresInSec).toBeGreaterThan(0);

    const keys = await f.client.currentKeys(issued.token);
    const v1 = await f.client.keyVersion(issued.token, 1);
    expect(v1.version).toBe(1);
    expect(v1.status).toBe('active');
    expect(v1.key.equals(keys.dek.key)).toBe(true);
    expect(keys.dek.key.equals(issued.dek.key)).toBe(true);
    expect(keys.nameKey.equals(issued.nameKey)).toBe(true);

    await f.client.endEditSession(issued.token);
    const err = await f.client.heartbeat(issued.token).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect(err).toMatchObject({ status: 401, code: 'EDIT_SESSION_REVOKED' });

    const { rows } = await f.t.deps.pool.query(
      `SELECT action, result, client FROM audit_log
        WHERE action IN ('login', 'logout', 'edit_session.issue', 'edit_session.end') ORDER BY id`,
    );
    expect(rows).toEqual([
      { action: 'login', result: 'ok', client: 'extension' },
      { action: 'edit_session.issue', result: 'ok', client: 'extension' },
      { action: 'logout', result: 'ok', client: 'extension' },
      { action: 'edit_session.end', result: 'ok', client: 'extension' },
    ]);
  });

  test('logout after issue leaves the refresh token unusable', async () => {
    const f = await setup();
    const { login, issued } = await loginAndIssue(f);
    const res = await fetch(`${f.baseUrl}/auth/refresh`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ refreshToken: login.refreshToken }),
    });
    expect(res.status).toBe(401);
    expect((await f.client.heartbeat(issued.token)).activeVersion).toBe(1);
  });

  test('SessionMonitor over real HTTP ends with revoked after member removal', async () => {
    const f = await setup();
    const { issued } = await loginAndIssue(f);
    const monitor = new SessionMonitor({ heartbeat: () => f.client.heartbeat(issued.token) });
    const ends: { reason: EndReason; code?: string }[] = [];
    monitor.onEnd((reason, code) => ends.push({ reason, code }));
    monitor.start(await f.client.heartbeat(issued.token));
    try {
      await monitor.tick();
      expect(ends).toEqual([]);
      await f.t.deps.projectService.removeMember(f.projectId, f.member.id);
      await monitor.tick();
      expect(ends).toEqual([{ reason: 'revoked', code: 'EDIT_SESSION_NOT_MEMBER' }]);
    } finally {
      monitor.stop();
    }
  });

  test('rekey lease → complete over real HTTP clears rekeyRequired', async () => {
    const f = await setup();
    const { issued } = await loginAndIssue(f);
    const other = await f.t.createUser('developer');
    await f.t.deps.projectService.addMember(f.projectId, other.id);
    await f.t.deps.projectService.removeMember(f.projectId, other.id);

    const noLease = await f.client.completeRekey(issued.token, 2).catch((e: unknown) => e);
    expect(noLease).toBeInstanceOf(ApiError);
    expect(noLease).toMatchObject({ status: 409, code: 'REKEY_LEASE_REQUIRED' });

    const lease = await f.client.acquireRekeyLease(issued.token);
    expect(lease.activeVersion).toBe(2);
    expect(lease.expiresInSec).toBeGreaterThan(0);
    await f.client.completeRekey(issued.token, 2);
    expect(await f.client.heartbeat(issued.token)).toMatchObject({ activeVersion: 2, rekeyRequired: false });
    await f.client.releaseRekeyLease(issued.token);
  });

  test('keyVersion of an unknown version is ApiError 404', async () => {
    const f = await setup();
    const { issued } = await loginAndIssue(f);
    const err = await f.client.keyVersion(issued.token, 99).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect(err).toMatchObject({ status: 404, code: 'NOT_FOUND' });
  });
});
