import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import type { AuditService } from '../audit/audit-service.js';
import type { RequestMeta } from '../auth/auth-service.js';
import { lockUserSessions } from '../auth/session-locks.js';
import { withTx } from '../db/pool.js';
import { revokeEditSessions } from '../edit-sessions/edit-session-service.js';
import type { KeyService } from '../keys/key-service.js';
import { USER_STATE_SQL, UserDisabledError, UserNotFoundError, type UserSummary } from '../users/user-service.js';

export interface ProjectSummary {
  id: string;
  name: string;
  rekeyRequired: boolean;
  activeVersion: number;
}

export interface AuditActor extends RequestMeta {
  userId?: string;
}

export class ProjectNotFoundError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ProjectNotFoundError';
  }
}

export class ProjectExistsError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ProjectExistsError';
  }
}

export class MemberNotFoundError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MemberNotFoundError';
  }
}

interface SummaryRow {
  id: string;
  name: string;
  rekey_required: boolean;
  active_version: number;
}

const SELECT_SUMMARY = `
  SELECT p.id, p.name, p.rekey_required, dk.version AS active_version
    FROM projects p JOIN data_keys dk ON dk.project_id = p.id AND dk.status = 'active'`;

const toSummary = (r: SummaryRow): ProjectSummary => ({
  id: r.id,
  name: r.name,
  rekeyRequired: r.rekey_required,
  activeVersion: r.active_version,
});

export class ProjectAccessDeniedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ProjectAccessDeniedError';
  }
}

export class RekeyStaleError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RekeyStaleError';
  }
}

function memberForeignKeyError(err: unknown, projectId: string, userId: string): unknown {
  const { code, constraint } = err as { code?: string; constraint?: string };
  if (code !== '23503') return err;
  if (constraint === 'project_members_project_id_fkey') return new ProjectNotFoundError(`no project ${projectId}`);
  if (constraint === 'project_members_user_id_fkey') return new UserNotFoundError(`no user ${userId}`);
  return err;
}

export class ProjectService {
  readonly #pool: pg.Pool;
  readonly #keys: KeyService;
  readonly #audit: AuditService;

  constructor(pool: pg.Pool, keys: KeyService, audit: AuditService) {
    this.#pool = pool;
    this.#keys = keys;
    this.#audit = audit;
  }

  async create(name: string, actor: AuditActor = {}): Promise<string> {
    const id = randomUUID();
    return withTx(this.#pool, async (c) => {
      await c.query('INSERT INTO projects (id, name) VALUES ($1, $2)', [id, name]).catch((err: unknown) => {
        const { code, constraint } = err as { code?: string; constraint?: string };
        if (code === '23505' && constraint === 'projects_name_key') throw new ProjectExistsError('project name is taken');
        throw err;
      });
      const version = await this.#keys.createProjectKey(id, c);
      await this.#keys.createNameKey(id, c);
      await this.#audit.record(
        { ...actor, projectId: id, action: 'project.create', result: 'ok', detail: { name, version } },
        c,
      );
      return id;
    });
  }

  async addMember(projectId: string, userId: string, actor: AuditActor = {}): Promise<void> {
    await withTx(this.#pool, async (c) => {
      // FOR SHARE waits for an in-flight disable (whose member snapshot can't see this insert) and
      // re-reads the committed row; must stay this transaction's first lock.
      const { rows } = await c.query<{ disabled_at: Date | null }>(
        'SELECT disabled_at FROM users WHERE id = $1 FOR SHARE',
        [userId],
      );
      if (rows.length === 0) throw new UserNotFoundError(`no user ${userId}`);
      if (rows[0]!.disabled_at) throw new UserDisabledError(`user ${userId} is disabled`);
      const { rowCount } = await c
        .query('INSERT INTO project_members (project_id, user_id) VALUES ($1, $2) ON CONFLICT DO NOTHING', [
          projectId,
          userId,
        ])
        .catch((err: unknown) => {
          throw memberForeignKeyError(err, projectId, userId);
        });
      if (rowCount === 0) return;
      await this.#audit.record(
        { ...actor, projectId, action: 'member.add', result: 'ok', detail: { memberId: userId } },
        c,
      );
    });
  }

  async removeMember(projectId: string, userId: string, actor: AuditActor = {}): Promise<{ newVersion: number }> {
    return withTx(this.#pool, async (c) => {
      const { rowCount } = await c.query('DELETE FROM project_members WHERE project_id = $1 AND user_id = $2', [
        projectId,
        userId,
      ]);
      if (rowCount === 0) throw new MemberNotFoundError(`user ${userId} is not a member of project ${projectId}`);
      const newVersion = await this.#rotate(c, projectId, actor, { reason: 'member_removed', memberId: userId });
      // Sessions lock after the master and project locks #rotate took (lock order).
      await lockUserSessions(c, userId);
      const editSessionsRevoked = await revokeEditSessions(c, userId, { projectId, reason: 'member_removed' });
      await this.#audit.record(
        { ...actor, projectId, action: 'member.remove', result: 'ok', detail: { memberId: userId, editSessionsRevoked } },
        c,
      );
      return { newVersion };
    });
  }

  async rotateKey(projectId: string, actor: AuditActor = {}): Promise<number> {
    return withTx(this.#pool, async (c) => {
      const { rowCount } = await c.query('SELECT 1 FROM projects WHERE id = $1', [projectId]);
      if (rowCount === 0) throw new ProjectNotFoundError(`no project ${projectId}`);
      return this.#rotate(c, projectId, actor, { reason: 'manual' });
    });
  }

  // c must be a READ COMMITTED transaction that holds no row locks a master-lock holder might wait
  // on, and that never took a project advisory lock without the master lock first (re-taking the
  // master lock is harmless).
  async rotateKeysForUser(userId: string, c: pg.PoolClient, actor: AuditActor = {}): Promise<string[]> {
    // Project id order keeps per-project lock acquisition consistent across concurrent callers.
    const { rows } = await c.query<{ project_id: string }>(
      'SELECT project_id FROM project_members WHERE user_id = $1 ORDER BY project_id',
      [userId],
    );
    const projectIds = rows.map((r) => r.project_id);
    for (const projectId of projectIds) {
      await this.#rotate(c, projectId, actor, { reason: 'user_disabled', memberId: userId });
    }
    return projectIds;
  }

  async isMember(projectId: string, userId: string): Promise<boolean> {
    const { rows } = await this.#pool.query<{ exists: boolean }>(
      'SELECT EXISTS (SELECT 1 FROM project_members WHERE project_id = $1 AND user_id = $2) AS exists',
      [projectId, userId],
    );
    return rows[0]!.exists;
  }

  // Key handlers re-check this after reading keys: a removal or disable commits its DEK rotation
  // together with the access change, so a read that saw the new key is followed by a failed check.
  async canAccessKeys(projectId: string, userId: string): Promise<boolean> {
    const { rows } = await this.#pool.query<{ exists: boolean }>(
      `SELECT EXISTS (
         SELECT 1 FROM project_members m JOIN users u ON u.id = m.user_id
          WHERE m.project_id = $1 AND m.user_id = $2 AND u.disabled_at IS NULL) AS exists`,
      [projectId, userId],
    );
    return rows[0]!.exists;
  }

  async listForUser(userId: string): Promise<ProjectSummary[]> {
    const { rows } = await this.#pool.query<SummaryRow>(
      `${SELECT_SUMMARY}
         JOIN project_members m ON m.project_id = p.id
        WHERE m.user_id = $1
        ORDER BY p.name`,
      [userId],
    );
    return rows.map(toSummary);
  }

  async listAll(): Promise<
    Array<{ id: string; name: string; activeVersion: number | null; rekeyRequired: boolean; memberCount: number }>
  > {
    const { rows } = await this.#pool.query<{
      id: string;
      name: string;
      active_version: number | null;
      rekey_required: boolean;
      member_count: number;
    }>(
      `SELECT p.id, p.name, dk.version AS active_version, p.rekey_required,
              (SELECT count(*)::int FROM project_members m WHERE m.project_id = p.id) AS member_count
         FROM projects p LEFT JOIN data_keys dk ON dk.project_id = p.id AND dk.status = 'active'
        ORDER BY p.name`,
    );
    return rows.map((r) => ({
      id: r.id,
      name: r.name,
      activeVersion: r.active_version,
      rekeyRequired: r.rekey_required,
      memberCount: r.member_count,
    }));
  }

  async listMembers(projectId: string): Promise<Array<{ userId: string; email: string; state: UserSummary['state'] }>> {
    const { rowCount } = await this.#pool.query('SELECT 1 FROM projects WHERE id = $1', [projectId]);
    if (rowCount === 0) throw new ProjectNotFoundError(`no project ${projectId}`);
    const { rows } = await this.#pool.query<{ user_id: string; email: string; state: UserSummary['state'] }>(
      `SELECT u.id AS user_id, u.email, ${USER_STATE_SQL} AS state
         FROM project_members m JOIN users u ON u.id = m.user_id
        WHERE m.project_id = $1
        ORDER BY u.email`,
      [projectId],
    );
    return rows.map((r) => ({ userId: r.user_id, email: r.email, state: r.state }));
  }

  async get(projectId: string): Promise<ProjectSummary> {
    const { rows } = await this.#pool.query<SummaryRow>(`${SELECT_SUMMARY} WHERE p.id = $1`, [projectId]);
    if (rows.length === 0) throw new ProjectNotFoundError(`no project ${projectId}`);
    return toSummary(rows[0]!);
  }

  async completeRekey(projectId: string, version: number, actor: AuditActor & { userId: string }): Promise<void> {
    const denial = await withTx(this.#pool, async (c): Promise<Error | undefined> => {
      const record = (result: 'ok' | 'denied', detail: Record<string, unknown>) =>
        this.#audit.record({ ...actor, projectId, action: 'rekey.complete', result, detail }, c);

      // Every DEK rotation and access removal updates this row in its own transaction, so once
      // the lock is held the next statement's snapshot includes any of them that committed first.
      // A single UPDATE is not enough: its re-check after a lock wait reuses the old snapshot for
      // the membership and data_keys conditions.
      await c.query('SELECT 1 FROM projects WHERE id = $1 FOR NO KEY UPDATE', [projectId]);
      const { rowCount } = await c.query(
        `UPDATE projects p SET rekey_required = false
           FROM data_keys dk
          WHERE p.id = $1 AND dk.project_id = p.id AND dk.status = 'active' AND dk.version = $2
            AND EXISTS (SELECT 1 FROM project_members m JOIN users u ON u.id = m.user_id
                         WHERE m.project_id = p.id AND m.user_id = $3 AND u.disabled_at IS NULL)`,
        [projectId, version, actor.userId],
      );
      if (rowCount === 1) {
        await record('ok', { version });
        return undefined;
      }

      const { rows } = await c.query<{ allowed: boolean; active_version: number | null }>(
        `SELECT EXISTS (SELECT 1 FROM project_members m JOIN users u ON u.id = m.user_id
                         WHERE m.project_id = $1 AND m.user_id = $2 AND u.disabled_at IS NULL) AS allowed,
                (SELECT version FROM data_keys WHERE project_id = $1 AND status = 'active') AS active_version`,
        [projectId, actor.userId],
      );
      const state = rows[0]!;
      if (!state.allowed) {
        await record('denied', { version, reason: 'not_member' });
        return new ProjectAccessDeniedError(`user ${actor.userId} cannot access project ${projectId}`);
      }
      await record('denied', { version, activeVersion: state.active_version, reason: 'stale' });
      return new RekeyStaleError(`version ${version} is not the active data key of project ${projectId}`);
    });
    if (denial) throw denial;
  }

  async #rotate(
    c: pg.PoolClient,
    projectId: string,
    actor: AuditActor,
    detail: { reason: string; memberId?: string },
  ): Promise<number> {
    const version = await this.#keys.createProjectKey(projectId, c);
    await c.query('UPDATE projects SET rekey_required = true WHERE id = $1', [projectId]);
    await this.#audit.record(
      { ...actor, projectId, action: 'dek.rotate', result: 'ok', detail: { version, ...detail } },
      c,
    );
    return version;
  }
}
