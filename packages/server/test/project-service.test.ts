import { randomBytes, randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { AuditService } from '../src/audit/audit-service.js';
import { withTx } from '../src/db/pool.js';
import { EnvKeyProvider } from '../src/keys/key-provider.js';
import { KeyService } from '../src/keys/key-service.js';
import {
  MemberNotFoundError,
  ProjectAccessDeniedError,
  ProjectNotFoundError,
  ProjectService,
  RekeyStaleError,
} from '../src/projects/project-service.js';
import { UserNotFoundError } from '../src/users/user-service.js';
import { createTestDb } from './helpers/db.js';

type TestDb = Awaited<ReturnType<typeof createTestDb>>;

describe('ProjectService', () => {
  let db: TestDb;
  let keys: KeyService;
  let svc: ProjectService;

  beforeEach(async () => {
    db = await createTestDb();
    const audit = new AuditService(db.pool);
    keys = new KeyService(db.pool, new EnvKeyProvider({ id: 'root', key: randomBytes(32) }), audit);
    await keys.verifyOrInit();
    svc = new ProjectService(db.pool, keys, audit);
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

  test('addMember, isMember and listForUser', async () => {
    const [a, b, c] = [await svc.create('b-proj'), await svc.create('a-proj'), await svc.create('c-proj')];
    const user = await insertUser();
    await svc.addMember(a, user);
    await svc.addMember(b, user);
    await svc.addMember(b, user);

    expect(await svc.isMember(a, user)).toBe(true);
    expect(await svc.isMember(c, user)).toBe(false);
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

    expect(await svc.isMember(project, user)).toBe(false);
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

  test('canAccessKeys requires membership and an active user', async () => {
    const project = await svc.create('p');
    const user = await insertUser();
    expect(await svc.canAccessKeys(project, user)).toBe(false);
    await svc.addMember(project, user);
    expect(await svc.canAccessKeys(project, user)).toBe(true);
    await db.pool.query('UPDATE users SET disabled_at = now() WHERE id = $1', [user]);
    expect(await svc.canAccessKeys(project, user)).toBe(false);
    expect(await svc.isMember(project, user)).toBe(true);
  });
});
