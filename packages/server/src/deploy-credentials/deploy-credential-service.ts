import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type pg from 'pg';
import type { AuditService } from '../audit/audit-service.js';
import { withTx } from '../db/pool.js';
import { SessionEpochError } from '../edit-sessions/edit-session-service.js';
import { ProjectNotFoundError, type AuditActor } from '../projects/project-service.js';
// A value import: user-service.ts may import this module only as a type.
import { UserDisabledError } from '../users/user-service.js';

export type DeployCredentialErrorCode = 'INVALID' | 'REVOKED' | 'EXPIRED';

export class DeployCredentialError extends Error {
  readonly code: DeployCredentialErrorCode;
  /** Unset for INVALID: nothing is known about that secret. */
  readonly credentialId?: string;
  readonly projectId?: string;

  constructor(code: DeployCredentialErrorCode, owner?: { credentialId: string; projectId: string }) {
    super(code);
    this.name = 'DeployCredentialError';
    this.code = code;
    if (owner) {
      this.credentialId = owner.credentialId;
      this.projectId = owner.projectId;
    }
  }
}

export class DeployCredentialLimitError extends Error {
  constructor() {
    super(`a project has at most ${MAX_LIVE_CREDENTIALS} live deploy credentials`);
    this.name = 'DeployCredentialLimitError';
  }
}

export class DeployCredentialNotFoundError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DeployCredentialNotFoundError';
  }
}

/** Per project; revoked and expired credentials do not count. */
export const MAX_LIVE_CREDENTIALS = 20;

export interface DeployCredentialStatus {
  id: string;
  projectId: string;
  expiresAt: Date;
  expiresInSec: number;
}

export type DeployCredentialRevokeReason = 'admin' | 'creator_disabled';

export interface DeployCredentialSummary {
  id: string;
  label: string;
  createdBy: string;
  createdAt: string;
  expiresAt: string;
  lastUsedAt: string | null;
  revokedAt: string | null;
  revokeReason: DeployCredentialRevokeReason | null;
}

export type CredentialActor = AuditActor & { userId: string };

interface SummaryRow {
  id: string;
  label: string;
  created_by: string;
  created_at: Date;
  expires_at: Date;
  last_used_at: Date | null;
  revoked_at: Date | null;
  revoke_reason: DeployCredentialRevokeReason | null;
}

interface StateRow {
  id: string;
  project_id: string;
  expires_at: Date;
  revoked: boolean;
  expired: boolean;
  remaining_sec: number;
}

const SECRET_PREFIX = 'sbdc_';
const SECRET_BYTES = 32;

// The whole string, prefix included. 256 random bits need no slow hash.
function hashSecret(secret: string): Buffer {
  return createHash('sha256').update(secret, 'utf8').digest();
}

export class DeployCredentialService {
  readonly #pool: pg.Pool;
  readonly #audit: AuditService;

  constructor(pool: pg.Pool, audit: AuditService) {
    this.#pool = pool;
    this.#audit = audit;
  }

  // Lock order: the creator's users row (FOR SHARE), then the projects row (FOR UPDATE), and nothing after
  // it. The first waits for a disable or a session revocation in flight and sees the committed row; the
  // second makes the count and the insert one step. No advisory lock may be taken while the projects row is
  // held: a key rotation holds the master and project locks and waits for that row. Credential rows are only
  // counted, never locked: a disable holds them while it waits for the projects row.
  async create(
    p: { projectId: string; label: string; expiresInDays: number; sessionEpoch: number },
    actor: CredentialActor,
  ): Promise<{ id: string; label: string; secret: string; expiresAt: string }> {
    return withTx(this.#pool, async (c) => {
      const { rows: users } = await c.query<{ disabled_at: Date | null; session_epoch: number }>(
        'SELECT disabled_at, session_epoch FROM users WHERE id = $1 FOR SHARE',
        [actor.userId],
      );
      if (!users[0] || users[0].disabled_at) throw new UserDisabledError(`user ${actor.userId} is disabled`);
      if (users[0].session_epoch !== p.sessionEpoch) throw new SessionEpochError();
      const { rowCount } = await c.query('SELECT 1 FROM projects WHERE id = $1 FOR UPDATE', [p.projectId]);
      if (rowCount === 0) throw new ProjectNotFoundError(`no project ${p.projectId}`);
      const { rows: live } = await c.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM deploy_credentials
          WHERE project_id = $1 AND revoked_at IS NULL AND expires_at > now()`,
        [p.projectId],
      );
      if (live[0]!.n >= MAX_LIVE_CREDENTIALS) throw new DeployCredentialLimitError();

      const id = randomUUID();
      const secret = SECRET_PREFIX + randomBytes(SECRET_BYTES).toString('base64url');
      const { rows } = await c.query<{ expires_at: Date }>(
        `INSERT INTO deploy_credentials (id, project_id, label, secret_hash, created_by, expires_at)
         VALUES ($1, $2, $3, $4, $5, now() + make_interval(secs => $6))
         RETURNING expires_at`,
        [id, p.projectId, p.label, hashSecret(secret), actor.userId, p.expiresInDays * 86_400],
      );
      const expiresAt = rows[0]!.expires_at.toISOString();
      await this.#audit.record(
        {
          ...actor,
          projectId: p.projectId,
          action: 'deploy_credential.create',
          result: 'ok',
          detail: { credentialId: id, label: p.label, expiresAt },
        },
        c,
      );
      return { id, label: p.label, secret, expiresAt };
    });
  }

  /** Newest first, revoked and expired ones included. Neither the secret nor its hash is ever selected. */
  async list(projectId: string): Promise<DeployCredentialSummary[]> {
    const { rowCount } = await this.#pool.query('SELECT 1 FROM projects WHERE id = $1', [projectId]);
    if (rowCount === 0) throw new ProjectNotFoundError(`no project ${projectId}`);
    const { rows } = await this.#pool.query<SummaryRow>(
      `SELECT id, label, created_by, created_at, expires_at, last_used_at, revoked_at, revoke_reason
         FROM deploy_credentials WHERE project_id = $1 ORDER BY created_at DESC, id DESC`,
      [projectId],
    );
    return rows.map((r) => ({
      id: r.id,
      label: r.label,
      createdBy: r.created_by,
      createdAt: r.created_at.toISOString(),
      expiresAt: r.expires_at.toISOString(),
      lastUsedAt: r.last_used_at?.toISOString() ?? null,
      revokedAt: r.revoked_at?.toISOString() ?? null,
      revokeReason: r.revoke_reason,
    }));
  }

  /** Revoking a revoked credential changes nothing and writes no audit row. Locks that credential's row only. */
  async revoke(projectId: string, credentialId: string, actor: CredentialActor): Promise<void> {
    await withTx(this.#pool, async (c) => {
      const { rows } = await c.query<{ label: string }>(
        `UPDATE deploy_credentials SET revoked_at = now(), revoke_reason = 'admin'
          WHERE id = $1 AND project_id = $2 AND revoked_at IS NULL RETURNING label`,
        [credentialId, projectId],
      );
      if (rows[0]) return this.#auditRevoke(c, actor, { id: credentialId, projectId, label: rows[0].label }, 'admin');
      const { rowCount } = await c.query('SELECT 1 FROM deploy_credentials WHERE id = $1 AND project_id = $2', [
        credentialId,
        projectId,
      ]);
      if (rowCount === 0) throw new DeployCredentialNotFoundError(`no deploy credential ${credentialId}`);
    });
  }

  // Order: unknown → revoked → expired.
  async validate(secret: string): Promise<DeployCredentialStatus> {
    const { rows } = await this.#pool.query<StateRow>(
      `SELECT id, project_id, expires_at, revoked_at IS NOT NULL AS revoked, expires_at <= now() AS expired,
              floor(extract(epoch FROM expires_at - now()))::int AS remaining_sec
         FROM deploy_credentials WHERE secret_hash = $1`,
      [hashSecret(secret)],
    );
    const state = rows[0];
    if (!state) throw new DeployCredentialError('INVALID');
    const owner = { credentialId: state.id, projectId: state.project_id };
    if (state.revoked) throw new DeployCredentialError('REVOKED', owner);
    if (state.expired) throw new DeployCredentialError('EXPIRED', owner);
    return { id: state.id, projectId: state.project_id, expiresAt: state.expires_at, expiresInSec: state.remaining_sec };
  }

  /**
   * The redeem's second check, after it has read the keys: sets last_used_at on a credential that is still
   * live. The UPDATE waits for a revocation that holds the row and then sees it. One that commits only after
   * this is caught by the app's next status check. The caller holds no lock.
   */
  async recordUse(secret: string): Promise<void> {
    const { rowCount } = await this.#pool.query(
      `UPDATE deploy_credentials SET last_used_at = now()
        WHERE secret_hash = $1 AND revoked_at IS NULL AND expires_at > now()`,
      [hashSecret(secret)],
    );
    if (rowCount === 1) return;
    await this.validate(secret);
    throw new DeployCredentialError('INVALID');
  }

  // Lock order: the caller holds the creator's users row, so no create of theirs is in flight, and takes the
  // master-key lock only afterwards. This locks credential rows in id order and nothing else.
  async revokeForCreator(c: pg.PoolClient, userId: string, actor: AuditActor): Promise<number> {
    const { rows } = await c.query<{ id: string; project_id: string; label: string }>(
      `SELECT id, project_id, label FROM deploy_credentials
        WHERE created_by = $1 AND revoked_at IS NULL AND expires_at > now() ORDER BY id FOR UPDATE`,
      [userId],
    );
    if (rows.length === 0) return 0;
    await c.query(
      `UPDATE deploy_credentials SET revoked_at = now(), revoke_reason = 'creator_disabled' WHERE id = ANY($1::uuid[])`,
      [rows.map((r) => r.id)],
    );
    for (const r of rows) {
      await this.#auditRevoke(c, actor, { id: r.id, projectId: r.project_id, label: r.label }, 'creator_disabled');
    }
    return rows.length;
  }

  async #auditRevoke(
    c: pg.PoolClient,
    actor: AuditActor,
    credential: { id: string; projectId: string; label: string },
    reason: DeployCredentialRevokeReason,
  ): Promise<void> {
    await this.#audit.record(
      {
        ...actor,
        projectId: credential.projectId,
        action: 'deploy_credential.revoke',
        result: 'ok',
        detail: { credentialId: credential.id, label: credential.label, reason },
      },
      c,
    );
  }
}
