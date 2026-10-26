import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type pg from 'pg';

export type BuildTokenErrorCode = 'INVALID' | 'EXPIRED' | 'USED';

export interface BuildTokenOwner {
  userId: string;
  projectId: string;
}

export class BuildTokenError extends Error {
  readonly code: BuildTokenErrorCode;
  readonly reason: string;
  readonly userId: string | undefined;
  readonly projectId: string | undefined;

  constructor(code: BuildTokenErrorCode, reason: string, owner?: BuildTokenOwner) {
    super(`build token ${reason}`);
    this.name = 'BuildTokenError';
    this.code = code;
    this.reason = reason;
    this.userId = owner?.userId;
    this.projectId = owner?.projectId;
  }
}

interface TokenStateRow {
  user_id: string;
  project_id: string;
  used: boolean;
  expired: boolean;
  disabled: boolean;
  member: boolean;
}

const TOKEN_BYTES = 32;

function hashToken(token: string): Buffer {
  return createHash('sha256').update(token, 'utf8').digest();
}

export class BuildTokenService {
  readonly #pool: pg.Pool;
  readonly #ttlSec: number;

  constructor(pool: pg.Pool, ttlSec: number) {
    this.#pool = pool;
    this.#ttlSec = ttlSec;
  }

  async issue(userId: string, projectId: string): Promise<{ token: string; expiresAt: string }> {
    const token = randomBytes(TOKEN_BYTES).toString('base64url');
    const { rows } = await this.#pool.query<{ expires_at: Date }>(
      `INSERT INTO build_tokens (id, token_hash, user_id, project_id, expires_at)
       VALUES ($1, $2, $3, $4, now() + make_interval(secs => $5))
       RETURNING expires_at`,
      [randomUUID(), hashToken(token), userId, projectId, this.#ttlSec],
    );
    return { token, expiresAt: rows[0]!.expires_at.toISOString() };
  }

  async redeem(token: string): Promise<BuildTokenOwner> {
    const tokenHash = hashToken(token);
    const { rows } = await this.#pool.query<{ user_id: string; project_id: string }>(
      `UPDATE build_tokens bt SET used_at = now()
        WHERE bt.token_hash = $1 AND bt.used_at IS NULL AND bt.expires_at > now()
          AND EXISTS (SELECT 1 FROM users u WHERE u.id = bt.user_id AND u.disabled_at IS NULL)
          AND EXISTS (SELECT 1 FROM project_members m WHERE m.project_id = bt.project_id AND m.user_id = bt.user_id)
        RETURNING bt.user_id, bt.project_id`,
      [tokenHash],
    );
    const redeemed = rows[0];
    if (redeemed) return { userId: redeemed.user_id, projectId: redeemed.project_id };
    throw await this.#rejection(tokenHash);
  }

  async #rejection(tokenHash: Buffer): Promise<BuildTokenError> {
    const { rows } = await this.#pool.query<TokenStateRow>(
      `SELECT bt.user_id, bt.project_id, bt.used_at IS NOT NULL AS used, bt.expires_at <= now() AS expired,
              u.disabled_at IS NOT NULL AS disabled,
              EXISTS (SELECT 1 FROM project_members m
                       WHERE m.project_id = bt.project_id AND m.user_id = bt.user_id) AS member
         FROM build_tokens bt JOIN users u ON u.id = bt.user_id
        WHERE bt.token_hash = $1`,
      [tokenHash],
    );
    const state = rows[0];
    if (!state) return new BuildTokenError('INVALID', 'unknown');
    const owner = { userId: state.user_id, projectId: state.project_id };
    if (state.used) return new BuildTokenError('USED', 'used', owner);
    if (state.expired) return new BuildTokenError('EXPIRED', 'expired', owner);
    if (state.disabled) return new BuildTokenError('INVALID', 'user_disabled', owner);
    if (!state.member) return new BuildTokenError('INVALID', 'not_member', owner);
    return new BuildTokenError('INVALID', 'unavailable', owner);
  }
}
