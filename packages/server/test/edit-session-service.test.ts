import { createHash, randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { EditSessionError } from '../src/edit-sessions/edit-session-service.js';
import { ProjectAccessDeniedError } from '../src/projects/project-service.js';
import { createTestApp, passwordHashOf, waitForLockWait, type TestApp, type TestUser } from './helpers/app.js';

describe('EditSessionService', () => {
  let t: TestApp;
  let user: TestUser;
  let projectId: string;

  beforeEach(async () => {
    t = await createTestApp();
    user = await t.createUser('developer');
    projectId = await t.deps.projectService.create('game');
    await t.deps.projectService.addMember(projectId, user.id);
  });

  afterEach(async () => {
    await t.drop();
  });

  const sessions = () => t.deps.editSessionService;
  const issue = (userId = user.id, project = projectId, cloneId = randomUUID()) =>
    sessions().issue(userId, project, cloneId, 0);

  async function sessionRow(id: string): Promise<{ revoked_at: Date | null; revoke_reason: string | null }> {
    const { rows } = await t.deps.pool.query('SELECT revoked_at, revoke_reason FROM edit_sessions WHERE id = $1', [id]);
    return rows[0];
  }

  async function liveSessions(userId = user.id): Promise<number> {
    const { rows } = await t.deps.pool.query<{ n: number }>(
      'SELECT count(*)::int AS n FROM edit_sessions WHERE user_id = $1 AND revoked_at IS NULL',
      [userId],
    );
    return rows[0]!.n;
  }

  async function expectCode(token: string, code: EditSessionError['code']): Promise<void> {
    const err = await sessions().validate(token).then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(EditSessionError);
    expect(err).toMatchObject({ code });
    expect((err as Error).message).not.toContain(token);
  }

  const disable = (userId: string) =>
    t.deps.userService.disable(userId, {
      auth: t.deps.authService,
      projects: t.deps.projectService,
      links: t.deps.links,
      credentials: t.deps.deployCredentials,
    });

  test('issue returns a 43-char token and stores only its hash', async () => {
    const cloneId = randomUUID();
    const { token, session } = await sessions().issue(user.id, projectId, cloneId, 0);
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(session).toEqual({ id: expect.any(String), userId: user.id, projectId, expiresAt: expect.any(Date) });

    const { rows } = await t.deps.pool.query<{ clone_id: string; token_hash: Buffer; ttl: number; expires_at: Date }>(
      `SELECT clone_id, token_hash, extract(epoch from expires_at - created_at)::int AS ttl, expires_at
         FROM edit_sessions WHERE id = $1`,
      [session.id],
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]!.clone_id).toBe(cloneId);
    expect(rows[0]!.token_hash.equals(createHash('sha256').update(token).digest())).toBe(true);
    expect(rows[0]!.ttl).toBe(86400);
    expect(rows[0]!.expires_at).toEqual(session.expiresAt);

    const { rows: raw } = await t.deps.pool.query('SELECT row_to_json(s)::text AS text FROM edit_sessions s');
    expect(raw[0].text).not.toContain(token);
  });

  test('issue rejects non-members and disabled users with ProjectAccessDeniedError', async () => {
    const outsider = await t.createUser('developer');
    await expect(issue(outsider.id)).rejects.toBeInstanceOf(ProjectAccessDeniedError);
    await expect(issue(randomUUID())).rejects.toBeInstanceOf(ProjectAccessDeniedError);
    await expect(issue(user.id, randomUUID())).rejects.toBeInstanceOf(ProjectAccessDeniedError);

    await t.deps.pool.query('UPDATE users SET disabled_at = now() WHERE id = $1', [user.id]);
    await expect(issue()).rejects.toBeInstanceOf(ProjectAccessDeniedError);

    const { rows } = await t.deps.pool.query('SELECT 1 FROM edit_sessions');
    expect(rows).toHaveLength(0);
  });

  test('validate reports active status with activeVersion, rekeyRequired and expiresInSec', async () => {
    const { token, session } = await issue();
    const status = await sessions().validate(token);
    expect(status).toEqual({ ...session, expiresInSec: expect.any(Number), activeVersion: 1, rekeyRequired: false });
    expect(Number.isInteger(status.expiresInSec)).toBe(true);
    expect(status.expiresInSec).toBeGreaterThanOrEqual(86395);
    expect(status.expiresInSec).toBeLessThanOrEqual(86400);

    const other = await t.createUser('developer');
    await t.deps.projectService.addMember(projectId, other.id);
    await t.deps.projectService.removeMember(projectId, other.id);
    expect(await sessions().validate(token)).toMatchObject({ activeVersion: 2, rekeyRequired: true });
  });

  test('validate error codes in order', async () => {
    await expectCode('not-a-token', 'INVALID');
    await expectCode('A'.repeat(43), 'INVALID');

    const { token, session } = await issue();
    await t.deps.pool.query(`UPDATE edit_sessions SET expires_at = now() - interval '1 second' WHERE id = $1`, [
      session.id,
    ]);
    await expectCode(token, 'EXPIRED');

    await sessions().end(session.id);
    await expectCode(token, 'REVOKED');

    await disable(user.id);
    expect(await sessionRow(session.id)).toMatchObject({ revoked_at: expect.any(Date) });
    await expectCode(token, 'USER_DISABLED');

    const member = await t.createUser('developer');
    await t.deps.projectService.addMember(projectId, member.id);
    const removed = await issue(member.id);
    await t.deps.projectService.removeMember(projectId, member.id);
    await expectCode(removed.token, 'NOT_MEMBER');
    const { rows: removals } = await t.deps.pool.query(
      `SELECT detail FROM audit_log WHERE action = 'member.remove' AND detail->>'memberId' = $1`,
      [member.id],
    );
    expect(removals).toEqual([{ detail: { memberId: member.id, editSessionsRevoked: 1 } }]);

    const err = await sessions().validate(removed.token).catch((e: unknown) => e);
    expect(err).toMatchObject({ userId: member.id, projectId });
  });

  test('revokeAllSessions revokes every edit session of the user with sessions_revoked', async () => {
    const second = await t.deps.projectService.create('engine');
    await t.deps.projectService.addMember(second, user.id);
    const a = await issue();
    const b = await issue(user.id, second);
    const other = await t.createUser('developer');
    await t.deps.projectService.addMember(projectId, other.id);
    const untouched = await issue(other.id);

    expect(await t.deps.authService.revokeAllSessions(user.id)).toEqual({ revoked: 0, editSessionsRevoked: 2 });

    for (const s of [a, b]) {
      expect(await sessionRow(s.session.id)).toEqual({ revoked_at: expect.any(Date), revoke_reason: 'sessions_revoked' });
      await expectCode(s.token, 'REVOKED');
    }
    expect(await sessionRow(untouched.session.id)).toEqual({ revoked_at: null, revoke_reason: null });
  });

  test('removeMember revokes only that project’s edit sessions with member_removed', async () => {
    const second = await t.deps.projectService.create('engine');
    await t.deps.projectService.addMember(second, user.id);
    const removed = await issue();
    const kept = await issue(user.id, second);

    await t.deps.projectService.removeMember(projectId, user.id);

    expect(await sessionRow(removed.session.id)).toEqual({ revoked_at: expect.any(Date), revoke_reason: 'member_removed' });
    expect(await sessionRow(kept.session.id)).toEqual({ revoked_at: null, revoke_reason: null });
    await expect(sessions().validate(kept.token)).resolves.toMatchObject({ projectId: second });
  });

  test('two clones can hold live sessions at once; end() ends only one', async () => {
    const a = await issue();
    const b = await issue();
    await expect(sessions().validate(a.token)).resolves.toMatchObject({ id: a.session.id });
    await expect(sessions().validate(b.token)).resolves.toMatchObject({ id: b.session.id });

    await sessions().end(a.session.id);
    expect(await sessionRow(a.session.id)).toEqual({ revoked_at: expect.any(Date), revoke_reason: 'ended' });
    await expectCode(a.token, 'REVOKED');
    await expect(sessions().validate(b.token)).resolves.toMatchObject({ id: b.session.id });
  });

  test('a disable racing an issue leaves no live session', async () => {
    const hold = await t.deps.pool.connect();
    let pending: Promise<PromiseSettledResult<unknown>[]> | undefined;
    try {
      await hold.query('BEGIN');
      await hold.query('UPDATE users SET disabled_at = now() WHERE id = $1', [user.id]);
      pending = Promise.allSettled([issue()]);
      await waitForLockWait(t, 'FOR SHARE');
      await hold.query('COMMIT');
    } finally {
      hold.release();
    }
    const [result] = await pending!;
    expect(result).toMatchObject({ status: 'rejected' });
    expect((result as PromiseRejectedResult).reason).toBeInstanceOf(ProjectAccessDeniedError);
    expect(await liveSessions()).toBe(0);
  });

  async function waitForSessionLockWaiters(n: number): Promise<void> {
    for (let i = 0; ; i++) {
      const { rows } = await t.deps.pool.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM pg_stat_activity
          WHERE datname = current_database() AND wait_event_type = 'Lock' AND position('refresh-user:' in query) > 0`,
      );
      if (rows[0]!.n >= n) return;
      if (i > 500) throw new Error(`fewer than ${n} backends waited on the sessions lock`);
      await new Promise((r) => setTimeout(r, 10));
    }
  }

  test('an issue committed before revokeAllSessions is revoked by it', async () => {
    const hold = await t.deps.pool.connect();
    let issued: Promise<Awaited<ReturnType<typeof issue>>> | undefined;
    let revoked: Promise<unknown> | undefined;
    try {
      await hold.query('BEGIN');
      await hold.query(`SELECT pg_advisory_xact_lock(hashtextextended('refresh-user:' || $1, 0))`, [user.id]);
      issued = issue();
      await waitForSessionLockWaiters(1);
      revoked = t.deps.authService.revokeAllSessions(user.id);
      // The revocation takes the users row first, so it queues behind the issue's FOR SHARE read.
      await waitForLockWait(t, 'SET session_epoch');
      await hold.query('COMMIT');
    } finally {
      hold.release();
    }
    const { token, session } = await issued!;
    await revoked!;
    expect(await sessionRow(session.id)).toEqual({ revoked_at: expect.any(Date), revoke_reason: 'sessions_revoked' });
    await expectCode(token, 'REVOKED');
  });

  test('account lockout leaves edit sessions active', async () => {
    const { token } = await issue();
    const hash = await passwordHashOf(t, user.id);
    for (let i = 0; i < t.deps.config.lockTotpThreshold; i++) {
      await t.deps.lockout.recordFailure(user.id, hash, 'totp', {});
    }
    const { rows } = await t.deps.pool.query('SELECT locked_at FROM users WHERE id = $1', [user.id]);
    expect(rows[0].locked_at).toBeInstanceOf(Date);
    await expect(sessions().validate(token)).resolves.toMatchObject({ userId: user.id, projectId });
  });
});
