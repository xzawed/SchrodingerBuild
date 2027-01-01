import { randomBytes, randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { AuditService } from '../src/audit/audit-service.js';
import { withTx } from '../src/db/pool.js';
import { EditSessionService } from '../src/edit-sessions/edit-session-service.js';
import { EnvKeyProvider } from '../src/keys/key-provider.js';
import { KeyService } from '../src/keys/key-service.js';
import {
  MemberNotFoundError,
  ProjectAccessDeniedError,
  ProjectNotFoundError,
  ProjectService,
  RekeyInProgressError,
  RekeyLeaseRequiredError,
  RekeyStaleError,
} from '../src/projects/project-service.js';
import { UserNotFoundError } from '../src/users/user-service.js';
import { createTestDb } from './helpers/db.js';

type TestDb = Awaited<ReturnType<typeof createTestDb>>;

describe('ProjectService', () => {
  let db: TestDb;
  let keys: KeyService;
  let svc: ProjectService;
  let sessions: EditSessionService;

  beforeEach(async () => {
    db = await createTestDb();
    const audit = new AuditService(db.pool);
    keys = new KeyService(db.pool, new EnvKeyProvider({ id: 'root', key: randomBytes(32) }), audit);
    await keys.verifyOrInit();
    svc = new ProjectService(db.pool, keys, audit, { rekeyLeaseSec: 1800 });
    sessions = new EditSessionService(db.pool, { editSessionTtlSec: 86400 });
  });

  afterEach(async () => {
    await db.drop();
  });

  async function insertUser(): Promise<string> {
    const id = randomUUID();
    await db.pool.query(
      `INSERT INTO users (id, email, password_hash, totp_secret_enc, role) VALUES ($1, $2, 'x', '\\x00', 'developer')`,
      [id, `${id}@test.local`],
    );
    return id;
  }

  async function dataKeys(projectId: string): Promise<Array<{ version: number; status: string }>> {
    const { rows } = await db.pool.query(
      'SELECT version, status FROM data_keys WHERE project_id = $1 ORDER BY version',
      [projectId],
    );
    return rows;
  }

  async function auditActions(projectId: string): Promise<Array<{ action: string; result: string; detail: object }>> {
    const { rows } = await db.pool.query(
      'SELECT action, result, detail FROM audit_log WHERE project_id = $1 ORDER BY id',
      [projectId],
    );
    return rows;
  }

  test('create makes project with active v1 and creator is not auto-member', async () => {
    const id = await svc.create('alpha');
    expect(await svc.get(id)).toEqual({ id, name: 'alpha', rekeyRequired: false, activeVersion: 1 });
    expect(await dataKeys(id)).toEqual([{ version: 1, status: 'active' }]);
    const { rows } = await db.pool.query('SELECT count(*)::int AS n FROM project_members');
    expect(rows[0].n).toBe(0);
    expect(await auditActions(id)).toEqual([
      { action: 'project.create', result: 'ok', detail: { name: 'alpha', version: 1 } },
    ]);
  });

  test('create makes a name key', async () => {
    const id = await svc.create('alpha');
    const nameKey = await keys.getNameKey(id);
    expect(nameKey).toHaveLength(32);
    expect(nameKey.equals((await keys.getActiveProjectKey(id)).key)).toBe(false);
    const { rows } = await db.pool.query('SELECT project_id FROM project_name_keys');
    expect(rows).toEqual([{ project_id: id }]);
  });

  test('DEK rotation by member removal keeps the name key', async () => {
    const project = await svc.create('p');
    const user = await insertUser();
    await svc.addMember(project, user);
    const before = await keys.getNameKey(project);

    await svc.removeMember(project, user);

    expect(await svc.get(project)).toMatchObject({ activeVersion: 2 });
    expect((await keys.getNameKey(project)).equals(before)).toBe(true);
  });

  test('create rolls back the project when the data key cannot be created', async () => {
    await db.pool.query('UPDATE master_keys SET retired_at = now()');
    await expect(svc.create('orphan')).rejects.toThrow();
    const { rows } = await db.pool.query('SELECT count(*)::int AS n FROM projects');
    expect(rows[0].n).toBe(0);
  });

  test('get of unknown project throws ProjectNotFoundError', async () => {
    await expect(svc.get(randomUUID())).rejects.toThrow(ProjectNotFoundError);
  });

  test('addMember, listMembers and listForUser', async () => {
    const [a, b, c] = [await svc.create('b-proj'), await svc.create('a-proj'), await svc.create('c-proj')];
    const user = await insertUser();
    await svc.addMember(a, user);
    await svc.addMember(b, user);
    await svc.addMember(b, user);

    expect((await svc.listMembers(a)).map((m) => m.userId)).toEqual([user]);
    expect(await svc.listMembers(c)).toEqual([]);
    expect(await svc.listForUser(user)).toEqual([
      { id: b, name: 'a-proj', rekeyRequired: false, activeVersion: 1 },
      { id: a, name: 'b-proj', rekeyRequired: false, activeVersion: 1 },
    ]);
    expect(await svc.listForUser(await insertUser())).toEqual([]);
    expect((await auditActions(b)).filter((r) => r.action === 'member.add')).toEqual([
      { action: 'member.add', result: 'ok', detail: { memberId: user } },
    ]);
  });

  test('addMember with unknown project or user throws not-found errors', async () => {
    const project = await svc.create('p');
    const user = await insertUser();
    await expect(svc.addMember(randomUUID(), user)).rejects.toThrow(ProjectNotFoundError);
    await expect(svc.addMember(project, randomUUID())).rejects.toThrow(UserNotFoundError);
  });

  test('removeMember rotates DEK and sets rekeyRequired', async () => {
    const project = await svc.create('p');
    const user = await insertUser();
    await svc.addMember(project, user);

    expect(await svc.removeMember(project, user)).toEqual({ newVersion: 2 });

    expect(await svc.listMembers(project)).toEqual([]);
    expect(await svc.get(project)).toMatchObject({ activeVersion: 2, rekeyRequired: true });
    expect(await dataKeys(project)).toEqual([
      { version: 1, status: 'readonly' },
      { version: 2, status: 'active' },
    ]);
    expect((await auditActions(project)).slice(-2)).toEqual([
      { action: 'dek.rotate', result: 'ok', detail: { version: 2, reason: 'member_removed', memberId: user } },
      { action: 'member.remove', result: 'ok', detail: { memberId: user, editSessionsRevoked: 0 } },
    ]);
  });

  test('removeMember of a non-member throws MemberNotFoundError and rotates nothing', async () => {
    const project = await svc.create('p');
    await expect(svc.removeMember(project, await insertUser())).rejects.toThrow(MemberNotFoundError);
    await expect(svc.removeMember(randomUUID(), await insertUser())).rejects.toThrow(MemberNotFoundError);
    expect(await svc.get(project)).toMatchObject({ activeVersion: 1, rekeyRequired: false });
  });

  test('rotateKeysForUser rotates only the user projects, in project id order', async () => {
    const projects = [await svc.create('a'), await svc.create('b'), await svc.create('c')];
    const [a, b, c] = projects as [string, string, string];
    const user = await insertUser();
    await svc.addMember(b, user);
    await svc.addMember(a, user);

    const rotated = await withTx(db.pool, (client) => svc.rotateKeysForUser(user, client));

    expect(rotated).toEqual([a, b].sort());
    for (const id of [a, b]) expect(await svc.get(id)).toMatchObject({ activeVersion: 2, rekeyRequired: true });
    expect(await svc.get(c)).toMatchObject({ activeVersion: 1, rekeyRequired: false });
    expect((await auditActions(a)).at(-1)).toEqual({
      action: 'dek.rotate',
      result: 'ok',
      detail: { version: 2, reason: 'user_disabled', memberId: user },
    });
  });

  test('rotateKeysForUser rolls back with the caller transaction', async () => {
    const project = await svc.create('p');
    const user = await insertUser();
    await svc.addMember(project, user);
    await expect(
      withTx(db.pool, async (client) => {
        await svc.rotateKeysForUser(user, client);
        throw new Error('caller failed');
      }),
    ).rejects.toThrow('caller failed');
    expect(await svc.get(project)).toMatchObject({ activeVersion: 1, rekeyRequired: false });
  });

  test('concurrent rotateKeysForUser on shared projects does not deadlock', async () => {
    const shared = [await svc.create('x'), await svc.create('y'), await svc.create('z')];
    const users = [await insertUser(), await insertUser()];
    for (const user of users) for (const p of shared) await svc.addMember(p, user);

    await Promise.all(users.map((user) => withTx(db.pool, (client) => svc.rotateKeysForUser(user, client))));

    for (const p of shared) expect(await svc.get(p)).toMatchObject({ activeVersion: 3, rekeyRequired: true });
  });

  async function rekeyAudit(project: string): Promise<Array<{ user_id: string; result: string; detail: object }>> {
    const { rows } = await db.pool.query(
      `SELECT user_id, result, detail FROM audit_log WHERE action = 'rekey.complete' AND project_id = $1 ORDER BY id`,
      [project],
    );
    return rows;
  }

  async function projectNeedingRekey(): Promise<{ project: string; user: string }> {
    const project = await svc.create('p');
    const [user, leaver] = [await insertUser(), await insertUser()];
    await svc.addMember(project, user);
    await svc.addMember(project, leaver);
    await svc.removeMember(project, leaver);
    return { project, user };
  }

  test('completeRekey with the active version clears rekeyRequired and is audited', async () => {
    const { project, user } = await projectNeedingRekey();

    await svc.completeRekey(project, 2, { userId: user, ip: '127.0.0.1', client: 'cli' });

    expect(await svc.get(project)).toMatchObject({ rekeyRequired: false, activeVersion: 2 });
    const { rows } = await db.pool.query(
      `SELECT user_id, result, ip, client, detail FROM audit_log WHERE action = 'rekey.complete' AND project_id = $1`,
      [project],
    );
    expect(rows).toEqual([{ user_id: user, result: 'ok', ip: '127.0.0.1', client: 'cli', detail: { version: 2 } }]);
  });

  test('completeRekey with a stale version throws RekeyStaleError and keeps the flag', async () => {
    const { project, user } = await projectNeedingRekey();
    await expect(svc.completeRekey(project, 1, { userId: user })).rejects.toThrow(RekeyStaleError);
    await expect(svc.completeRekey(project, 3, { userId: user })).rejects.toThrow(RekeyStaleError);
    expect(await svc.get(project)).toMatchObject({ rekeyRequired: true, activeVersion: 2 });
    expect(await rekeyAudit(project)).toEqual([
      { user_id: user, result: 'denied', detail: { version: 1, activeVersion: 2, reason: 'stale' } },
      { user_id: user, result: 'denied', detail: { version: 3, activeVersion: 2, reason: 'stale' } },
    ]);
  });

  test("removed user's completeRekey right after removal is rejected and the flag stays set", async () => {
    const project = await svc.create('p');
    const user = await insertUser();
    await svc.addMember(project, user);
    await svc.removeMember(project, user);

    await expect(svc.completeRekey(project, 2, { userId: user })).rejects.toThrow(ProjectAccessDeniedError);

    expect(await svc.get(project)).toMatchObject({ rekeyRequired: true, activeVersion: 2 });
    expect(await rekeyAudit(project)).toEqual([
      { user_id: user, result: 'denied', detail: { version: 2, reason: 'not_member' } },
    ]);
  });

  test('disabled member and unknown project are denied by completeRekey', async () => {
    const { project, user } = await projectNeedingRekey();
    await db.pool.query('UPDATE users SET disabled_at = now() WHERE id = $1', [user]);
    await expect(svc.completeRekey(project, 2, { userId: user })).rejects.toThrow(ProjectAccessDeniedError);
    expect(await svc.get(project)).toMatchObject({ rekeyRequired: true });
    await expect(svc.completeRekey(randomUUID(), 1, { userId: user })).rejects.toThrow(ProjectAccessDeniedError);
  });

  test('completeRekey waiting on a concurrent removal sees the removal once it commits', async () => {
    const project = await svc.create('p');
    const user = await insertUser();
    await svc.addMember(project, user);

    const removal = await db.pool.connect();
    try {
      await removal.query('BEGIN');
      await removal.query('DELETE FROM project_members WHERE project_id = $1 AND user_id = $2', [project, user]);
      await keys.createProjectKey(project, removal);
      await removal.query('UPDATE projects SET rekey_required = true WHERE id = $1', [project]);

      const pending = svc.completeRekey(project, 1, { userId: user }).then(
        () => 'cleared',
        (err: unknown) => (err instanceof Error ? err.name : 'unknown'),
      );
      await waitForLockWaiters(1);
      await removal.query('COMMIT');

      expect(await pending).toBe('ProjectAccessDeniedError');
    } finally {
      removal.release();
    }
    expect(await svc.get(project)).toMatchObject({ rekeyRequired: true, activeVersion: 2 });
  });

  async function waitForLockWaiters(n: number): Promise<void> {
    for (let i = 0; i < 200; i++) {
      const { rows } = await db.pool.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM pg_stat_activity
          WHERE datname = current_database() AND wait_event_type = 'Lock'`,
      );
      if (rows[0]!.n >= n) return;
      await new Promise((r) => setTimeout(r, 10));
    }
    throw new Error('no backend started waiting on a lock');
  }

  async function editSession(project: string, user: string): Promise<string> {
    return (await sessions.issue(user, project, randomUUID(), 0)).session.id;
  }

  async function leaseRow(project: string): Promise<{ session: string | null; expires_at: Date | null }> {
    const { rows } = await db.pool.query(
      'SELECT rekey_lease_session AS session, rekey_lease_expires_at AS expires_at FROM projects WHERE id = $1',
      [project],
    );
    return rows[0];
  }

  async function auditOf(project: string, action: string): Promise<Array<{ result: string; detail: object }>> {
    const { rows } = await db.pool.query(
      'SELECT result, detail FROM audit_log WHERE action = $2 AND project_id = $1 ORDER BY id',
      [project, action],
    );
    return rows;
  }

  const expireLease = (project: string) =>
    db.pool.query(`UPDATE projects SET rekey_lease_expires_at = now() - interval '1 second' WHERE id = $1`, [project]);

  test('acquireRekeyLease grants the lease with the active version and renews it for the same session', async () => {
    const { project, user } = await projectNeedingRekey();
    const a = await editSession(project, user);

    const lease = await svc.acquireRekeyLease(project, a, { userId: user, ip: '127.0.0.1', client: 'extension' });

    expect(lease).toEqual({ expiresAt: expect.any(String), expiresInSec: 1800, activeVersion: 2 });
    const row = await leaseRow(project);
    expect(row.session).toBe(a);
    expect(row.expires_at!.toISOString()).toBe(lease.expiresAt);

    await db.pool.query(`UPDATE projects SET rekey_lease_expires_at = now() + interval '1 minute' WHERE id = $1`, [
      project,
    ]);
    const shortened = (await leaseRow(project)).expires_at!.getTime();
    const renewed = await svc.acquireRekeyLease(project, a, { userId: user });
    expect(Date.parse(renewed.expiresAt)).toBeGreaterThan(shortened + 1000 * 1000);
    expect(await leaseRow(project)).toEqual({ session: a, expires_at: new Date(renewed.expiresAt) });

    const { rows } = await db.pool.query(
      `SELECT user_id, ip, client FROM audit_log WHERE action = 'rekey.lease' AND project_id = $1 ORDER BY id LIMIT 1`,
      [project],
    );
    expect(rows).toEqual([{ user_id: user, ip: '127.0.0.1', client: 'extension' }]);
    expect(await auditOf(project, 'rekey.lease')).toEqual([
      { result: 'ok', detail: { version: 2, leaseSec: 1800, rekeyRequired: true } },
      { result: 'ok', detail: { version: 2, leaseSec: 1800, rekeyRequired: true } },
    ]);
  });

  test('another session cannot take a live lease, but can once it expires or its session is revoked or expired', async () => {
    const { project, user } = await projectNeedingRekey();
    const a = await editSession(project, user);
    const b = await editSession(project, user);
    await svc.acquireRekeyLease(project, a, { userId: user });

    await expect(svc.acquireRekeyLease(project, b, { userId: user })).rejects.toThrow(RekeyInProgressError);
    expect((await leaseRow(project)).session).toBe(a);

    await expireLease(project);
    await svc.acquireRekeyLease(project, b, { userId: user });
    expect((await leaseRow(project)).session).toBe(b);

    await sessions.end(b);
    await svc.acquireRekeyLease(project, a, { userId: user });
    expect((await leaseRow(project)).session).toBe(a);

    const c = await editSession(project, user);
    await db.pool.query(`UPDATE edit_sessions SET expires_at = now() - interval '1 second' WHERE id = $1`, [a]);
    await svc.acquireRekeyLease(project, c, { userId: user });
    expect((await leaseRow(project)).session).toBe(c);

    expect((await auditOf(project, 'rekey.lease')).map((r) => [r.result, r.detail])).toEqual([
      ['ok', { version: 2, leaseSec: 1800, rekeyRequired: true }],
      ['denied', { reason: 'in_progress' }],
      ['ok', { version: 2, leaseSec: 1800, rekeyRequired: true }],
      ['ok', { version: 2, leaseSec: 1800, rekeyRequired: true }],
      ['ok', { version: 2, leaseSec: 1800, rekeyRequired: true }],
    ]);
  });

  test('acquireRekeyLease works without rekeyRequired and denies disabled or removed members first', async () => {
    const project = await svc.create('p');
    const [user, disabled, removed] = [await insertUser(), await insertUser(), await insertUser()];
    for (const u of [user, disabled, removed]) await svc.addMember(project, u);
    const [a, d, r] = [
      await editSession(project, user),
      await editSession(project, disabled),
      await editSession(project, removed),
    ];

    expect(await svc.acquireRekeyLease(project, a, { userId: user })).toMatchObject({ activeVersion: 1 });

    await db.pool.query('UPDATE users SET disabled_at = now() WHERE id = $1', [disabled]);
    await expect(svc.acquireRekeyLease(project, d, { userId: disabled })).rejects.toThrow(ProjectAccessDeniedError);
    await svc.removeMember(project, removed);
    await expect(svc.acquireRekeyLease(project, r, { userId: removed })).rejects.toThrow(ProjectAccessDeniedError);
    await expect(svc.acquireRekeyLease(randomUUID(), a, { userId: user })).rejects.toThrow(ProjectAccessDeniedError);

    expect((await leaseRow(project)).session).toBe(a);
    expect(await auditOf(project, 'rekey.lease')).toEqual([
      { result: 'ok', detail: { version: 1, leaseSec: 1800, rekeyRequired: false } },
      { result: 'denied', detail: { reason: 'not_member' } },
      { result: 'denied', detail: { reason: 'not_member' } },
    ]);
  });

  test('acquireRekeyLease refuses a session revoked or expired after the route checked it', async () => {
    const { project, user } = await projectNeedingRekey();
    const [revoked, expired] = [await editSession(project, user), await editSession(project, user)];
    await db.pool.query(
      `UPDATE edit_sessions SET revoked_at = now(), revoke_reason = 'sessions_revoked' WHERE id = $1`,
      [revoked],
    );
    await db.pool.query(`UPDATE edit_sessions SET expires_at = now() - interval '1 second' WHERE id = $1`, [expired]);

    await expect(svc.acquireRekeyLease(project, revoked, { userId: user })).rejects.toMatchObject({
      name: 'EditSessionError',
      code: 'REVOKED',
    });
    await expect(svc.acquireRekeyLease(project, expired, { userId: user })).rejects.toMatchObject({
      name: 'EditSessionError',
      code: 'EXPIRED',
    });

    expect(await leaseRow(project)).toEqual({ session: null, expires_at: null });
    expect(await auditOf(project, 'rekey.lease')).toEqual([
      { result: 'denied', detail: { reason: 'session_ended' } },
      { result: 'denied', detail: { reason: 'session_ended' } },
    ]);
    await svc.acquireRekeyLease(project, await editSession(project, user), { userId: user });
  });

  test('the lease never outlives the session that holds it', async () => {
    const { project, user } = await projectNeedingRekey();
    const a = await editSession(project, user);
    await db.pool.query(`UPDATE edit_sessions SET expires_at = now() + interval '10 minutes' WHERE id = $1`, [a]);
    const { rows } = await db.pool.query<{ expires_at: Date }>('SELECT expires_at FROM edit_sessions WHERE id = $1', [a]);

    const lease = await svc.acquireRekeyLease(project, a, { userId: user });

    expect(lease.expiresAt).toBe(rows[0]!.expires_at.toISOString());
    expect(lease.expiresInSec).toBeGreaterThan(590);
    expect(lease.expiresInSec).toBeLessThanOrEqual(600);
    expect((await leaseRow(project)).expires_at).toEqual(rows[0]!.expires_at);
    expect(await auditOf(project, 'rekey.lease')).toEqual([
      { result: 'ok', detail: { version: 2, leaseSec: lease.expiresInSec, rekeyRequired: true } },
    ]);
  });

  test('completeRekey checks the lease before the version', async () => {
    const { project, user } = await projectNeedingRekey();
    const [a, b] = [await editSession(project, user), await editSession(project, user)];

    await expect(svc.completeRekey(project, 1, { userId: user }, { editSessionId: a })).rejects.toThrow(
      RekeyLeaseRequiredError,
    );
    await svc.acquireRekeyLease(project, b, { userId: user });
    await expect(svc.completeRekey(project, 1, { userId: user })).rejects.toThrow(RekeyInProgressError);

    expect(await svc.get(project)).toMatchObject({ rekeyRequired: true });
    expect((await rekeyAudit(project)).map((r) => r.detail)).toEqual([
      { version: 1, reason: 'no_lease' },
      { version: 1, reason: 'leased' },
    ]);
  });

  test('the lease length comes from rekeyLeaseSec', async () => {
    const short = new ProjectService(db.pool, keys, new AuditService(db.pool), { rekeyLeaseSec: 60 });
    const project = await short.create('p');
    const user = await insertUser();
    await short.addMember(project, user);
    const lease = await short.acquireRekeyLease(project, await editSession(project, user), { userId: user });
    expect(lease.expiresInSec).toBe(60);
    expect(await auditOf(project, 'rekey.lease')).toEqual([
      { result: 'ok', detail: { version: 1, leaseSec: 60, rekeyRequired: false } },
    ]);
  });

  test("completeRekey through an edit session needs that session's live lease and clears it", async () => {
    const { project, user } = await projectNeedingRekey();
    const a = await editSession(project, user);
    const b = await editSession(project, user);
    const viaA = { editSessionId: a };

    await expect(svc.completeRekey(project, 2, { userId: user }, viaA)).rejects.toThrow(RekeyLeaseRequiredError);
    await svc.acquireRekeyLease(project, b, { userId: user });
    await expect(svc.completeRekey(project, 2, { userId: user }, viaA)).rejects.toThrow(RekeyLeaseRequiredError);
    await expireLease(project);
    await expect(svc.completeRekey(project, 2, { userId: user }, { editSessionId: b })).rejects.toThrow(
      RekeyLeaseRequiredError,
    );
    expect(await svc.get(project)).toMatchObject({ rekeyRequired: true });

    await svc.acquireRekeyLease(project, a, { userId: user });
    await expect(svc.completeRekey(project, 1, { userId: user }, viaA)).rejects.toThrow(RekeyStaleError);
    expect((await leaseRow(project)).session).toBe(a);
    await svc.completeRekey(project, 2, { userId: user }, viaA);

    expect(await svc.get(project)).toMatchObject({ rekeyRequired: false, activeVersion: 2 });
    expect(await leaseRow(project)).toEqual({ session: null, expires_at: null });
    expect(await rekeyAudit(project)).toEqual([
      { user_id: user, result: 'denied', detail: { version: 2, reason: 'no_lease' } },
      { user_id: user, result: 'denied', detail: { version: 2, reason: 'no_lease' } },
      { user_id: user, result: 'denied', detail: { version: 2, reason: 'no_lease' } },
      { user_id: user, result: 'denied', detail: { version: 1, activeVersion: 2, reason: 'stale' } },
      { user_id: user, result: 'ok', detail: { version: 2 } },
    ]);
  });

  test('completeRekey through a revoked session is refused even if its lease has not expired', async () => {
    const { project, user } = await projectNeedingRekey();
    const a = await editSession(project, user);
    await svc.acquireRekeyLease(project, a, { userId: user });
    await sessions.end(a);
    await expect(svc.completeRekey(project, 2, { userId: user }, { editSessionId: a })).rejects.toThrow(
      RekeyLeaseRequiredError,
    );
    expect(await svc.get(project)).toMatchObject({ rekeyRequired: true });
  });

  test('completeRekey checks membership before the lease', async () => {
    const { project, user } = await projectNeedingRekey();
    const a = await editSession(project, user);
    await svc.acquireRekeyLease(project, a, { userId: user });
    const outsider = await insertUser();
    await expect(svc.completeRekey(project, 2, { userId: outsider })).rejects.toThrow(ProjectAccessDeniedError);
    await expect(svc.completeRekey(project, 2, { userId: outsider }, { editSessionId: a })).rejects.toThrow(
      ProjectAccessDeniedError,
    );
    expect((await rekeyAudit(project)).map((r) => r.detail)).toEqual([
      { version: 2, reason: 'not_member' },
      { version: 2, reason: 'not_member' },
    ]);
  });

  test('user-path completeRekey is refused while a live lease exists and proceeds once it expired', async () => {
    const { project, user } = await projectNeedingRekey();
    await svc.acquireRekeyLease(project, await editSession(project, user), { userId: user });

    await expect(svc.completeRekey(project, 2, { userId: user })).rejects.toThrow(RekeyInProgressError);
    expect(await svc.get(project)).toMatchObject({ rekeyRequired: true });

    await expireLease(project);
    await svc.completeRekey(project, 2, { userId: user });
    expect(await svc.get(project)).toMatchObject({ rekeyRequired: false });
    expect(await rekeyAudit(project)).toEqual([
      { user_id: user, result: 'denied', detail: { version: 2, reason: 'leased' } },
      { user_id: user, result: 'ok', detail: { version: 2 } },
    ]);
  });

  test('releaseRekeyLease clears only the caller session lease', async () => {
    const { project, user } = await projectNeedingRekey();
    const a = await editSession(project, user);
    const b = await editSession(project, user);
    await svc.acquireRekeyLease(project, a, { userId: user });

    await svc.releaseRekeyLease(project, b, { userId: user });
    expect((await leaseRow(project)).session).toBe(a);
    expect(await auditOf(project, 'rekey.release')).toEqual([]);

    await svc.releaseRekeyLease(project, a, { userId: user });
    expect(await leaseRow(project)).toEqual({ session: null, expires_at: null });
    await svc.releaseRekeyLease(project, a, { userId: user });
    expect(await auditOf(project, 'rekey.release')).toEqual([{ result: 'ok', detail: {} }]);

    await svc.acquireRekeyLease(project, b, { userId: user });
    expect((await leaseRow(project)).session).toBe(b);
  });

  async function acquireDuringRemoval(removed: 'self' | 'other'): Promise<unknown> {
    const project = await svc.create(`p-${removed}`);
    const [user, other] = [await insertUser(), await insertUser()];
    await svc.addMember(project, user);
    await svc.addMember(project, other);
    const a = await editSession(project, user);

    const removal = await db.pool.connect();
    try {
      await removal.query('BEGIN');
      await removal.query('DELETE FROM project_members WHERE project_id = $1 AND user_id = $2', [
        project,
        removed === 'self' ? user : other,
      ]);
      await keys.createProjectKey(project, removal);
      await removal.query('UPDATE projects SET rekey_required = true WHERE id = $1', [project]);

      const pending = svc.acquireRekeyLease(project, a, { userId: user }).catch((err: unknown) => err);
      await waitForLockWaiters(1);
      await removal.query('COMMIT');
      return await pending;
    } finally {
      removal.release();
    }
  }

  test('acquireRekeyLease waiting on a concurrent removal sees the removal once it commits', async () => {
    expect(await acquireDuringRemoval('self')).toBeInstanceOf(ProjectAccessDeniedError);
    expect(await acquireDuringRemoval('other')).toMatchObject({ activeVersion: 2, expiresInSec: 1800 });
  });

  test('canAccessKeys requires membership and an active user', async () => {
    const project = await svc.create('p');
    const user = await insertUser();
    expect(await svc.canAccessKeys(project, user)).toBe(false);
    await svc.addMember(project, user);
    expect(await svc.canAccessKeys(project, user)).toBe(true);
    await db.pool.query('UPDATE users SET disabled_at = now() WHERE id = $1', [user]);
    expect(await svc.canAccessKeys(project, user)).toBe(false);
    expect((await svc.listMembers(project)).map((m) => m.userId)).toEqual([user]);
  });
});
