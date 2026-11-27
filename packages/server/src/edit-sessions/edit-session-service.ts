import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type pg from 'pg';
import { lockUserSessions } from '../auth/session-locks.js';
import type { Config } from '../config.js';
import { withTx } from '../db/pool.js';
import { ProjectAccessDeniedError } from '../projects/access-error.js';

export type EditSessionErrorCode = 'INVALID' | 'EXPIRED' | 'REVOKED' | 'USER_DISABLED' | 'NOT_MEMBER';

export class EditSessionError extends Error {
  readonly code: EditSessionErrorCode;
  readonly userId?: string;
  readonly projectId?: string;

  constructor(code: EditSessionErrorCode, owner?: { userId: string; projectId: string }) {
    super(code);
    this.name = 'EditSessionError';
    this.code = code;
    if (owner) {
      this.userId = owner.userId;
      this.projectId = owner.projectId;
    }
  }
}

// The access token was issued before a session revocation. Not an AuthError: auth-service imports
// this module, so importing it back would make a cycle. errors.ts maps it to 401 INVALID_TOKEN.
export class SessionEpochError extends Error {
  constructor() {
    super('SESSIONS_REVOKED');
    this.name = 'SessionEpochError';
  }
}

export interface EditSession {
  id: string;
  userId: string;
  projectId: string;
  cloneId: string;
  expiresAt: Date;
}

export interface EditSessionStatus extends EditSession {
  expiresInSec: number;
  activeVersion: number;
  rekeyRequired: boolean;
}

interface StatusRow {
  id: string;
  user_id: string;
  project_id: string;
  clone_id: string;
  expires_at: Date;
  disabled: boolean;
  member: boolean;
  revoked: boolean;
  expired: boolean;
  remaining_sec: string;
  active_version: number;
  rekey_required: boolean;
}

const TOKEN_BYTES = 32;

function hashToken(token: string): Buffer {
  return createHash('sha256').update(token, 'utf8').digest();
}

// The caller must hold lockUserSessions(c, userId): an issue that commits while this UPDATE's
// snapshot is taken would otherwise stay live.
export async function revokeEditSessions(
  c: pg.PoolClient,
  userId: string,
  opts: { projectId?: string; reason: 'sessions_revoked' | 'member_removed' },
): Promise<number> {
  const { rowCount } = await c.query(
    `UPDATE edit_sessions SET revoked_at = now(), revoke_reason = $2
      WHERE user_id = $1 AND revoked_at IS NULL${opts.projectId === undefined ? '' : ' AND project_id = $3'}`,
    opts.projectId === undefined ? [userId, opts.reason] : [userId, opts.reason, opts.projectId],
  );
  return rowCount ?? 0;
}

export class EditSessionService {
  readonly #pool: pg.Pool;
  readonly #ttlSec: number;

  constructor(pool: pg.Pool, cfg: Pick<Config, 'editSessionTtlSec'>) {
    this.#pool = pool;
    this.#ttlSec = cfg.editSessionTtlSec;
  }

  // Statement order is what serializes an issue against a disable, a member removal and a session
  // revocation: the FOR SHARE reads wait for an in-flight disable, removal or epoch bump and
  // re-read the committed rows, and the sessions lock orders the insert before or after any
  // revocation. The users row lock comes first, before anything a master-lock holder could wait on.
  // `sessionEpoch` is the one the caller's access token carries.
  async issue(
    userId: string,
    projectId: string,
    cloneId: string,
    sessionEpoch: number,
  ): Promise<{ token: string; session: EditSession }> {
    return withTx(this.#pool, async (c) => {
      const denied = () => new ProjectAccessDeniedError(`user ${userId} cannot access project ${projectId}`);
      const { rows: users } = await c.query<{ disabled_at: Date | null; session_epoch: number }>(
        'SELECT disabled_at, session_epoch FROM users WHERE id = $1 FOR SHARE',
        [userId],
      );
      if (!users[0] || users[0].disabled_at) throw denied();
      if (users[0].session_epoch !== sessionEpoch) throw new SessionEpochError();
      const { rowCount } = await c.query(
        'SELECT 1 FROM project_members WHERE project_id = $1 AND user_id = $2 FOR SHARE',
        [projectId, userId],
      );
      if (rowCount === 0) throw denied();
      await lockUserSessions(c, userId);

      const token = randomBytes(TOKEN_BYTES).toString('base64url');
      const id = randomUUID();
      const { rows } = await c.query<{ expires_at: Date }>(
        `INSERT INTO edit_sessions (id, user_id, project_id, clone_id, token_hash, expires_at)
         VALUES ($1, $2, $3, $4, $5, now() + make_interval(secs => $6))
         RETURNING expires_at`,
        [id, userId, projectId, cloneId, hashToken(token), this.#ttlSec],
      );
      return { token, session: { id, userId, projectId, cloneId, expiresAt: rows[0]!.expires_at } };
    });
  }

  // Order: unknown → disabled → not a member → revoked → expired. Access loss outranks revocation
  // because disable and member removal also revoke.
  async validate(token: string): Promise<EditSessionStatus> {
    const { rows } = await this.#pool.query<StatusRow>(
      `SELECT s.id, s.user_id, s.project_id, s.clone_id, s.expires_at,
              u.disabled_at IS NOT NULL AS disabled,
              EXISTS (SELECT 1 FROM project_members m
                       WHERE m.project_id = s.project_id AND m.user_id = s.user_id) AS member,
              s.revoked_at IS NOT NULL AS revoked,
              s.expires_at <= now() AS expired,
              extract(epoch from s.expires_at - now()) AS remaining_sec,
              dk.version AS active_version, p.rekey_required
         FROM edit_sessions s
         JOIN users u ON u.id = s.user_id
         JOIN projects p ON p.id = s.project_id
         JOIN data_keys dk ON dk.project_id = s.project_id AND dk.status = 'active'
        WHERE s.token_hash = $1`,
      [hashToken(token)],
    );
    const row = rows[0];
    if (!row) throw new EditSessionError('INVALID');
    const owner = { userId: row.user_id, projectId: row.project_id };
    if (row.disabled) throw new EditSessionError('USER_DISABLED', owner);
    if (!row.member) throw new EditSessionError('NOT_MEMBER', owner);
    if (row.revoked) throw new EditSessionError('REVOKED', owner);
    if (row.expired) throw new EditSessionError('EXPIRED', owner);
    return {
      id: row.id,
      userId: row.user_id,
      projectId: row.project_id,
      cloneId: row.clone_id,
      expiresAt: row.expires_at,
      expiresInSec: Math.max(0, Math.floor(Number(row.remaining_sec))),
      activeVersion: row.active_version,
      rekeyRequired: row.rekey_required,
    };
  }

  async end(sessionId: string): Promise<void> {
    await this.#pool.query(
      `UPDATE edit_sessions SET revoked_at = now(), revoke_reason = 'ended' WHERE id = $1 AND revoked_at IS NULL`,
      [sessionId],
    );
  }
}
