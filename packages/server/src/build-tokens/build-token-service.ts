import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type pg from 'pg';
import { withTx } from '../db/pool.js';

export type BuildTokenErrorCode = 'INVALID' | 'EXPIRED' | 'USED';

export interface BuildTokenOwner {
  userId: string;
  projectId: string;
}

/** 'build' redeems to the data keys and the name key, 'run' only to the derived artifact keys (M3-A). */
export type BuildTokenPurpose = 'build' | 'run';

/** A redeemed token's owner, the session epoch it was issued under, and what it unlocks. */
export interface RedeemedBuildToken extends BuildTokenOwner {
  sessionEpoch: number;
  purpose: BuildTokenPurpose;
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
  revoked: boolean;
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

  /** `sessionEpoch` is the one the issuing access token carries (users.session_epoch when it was verified). */
  async issue(
    userId: string,
    projectId: string,
    sessionEpoch: number,
    purpose: BuildTokenPurpose,
  ): Promise<{ token: string; expiresAt: string }> {
    const token = randomBytes(TOKEN_BYTES).toString('base64url');
    const { rows } = await this.#pool.query<{ expires_at: Date }>(
      `INSERT INTO build_tokens (id, token_hash, user_id, project_id, expires_at, session_epoch, purpose)
       VALUES ($1, $2, $3, $4, now() + make_interval(secs => $5), $6, $7)
       RETURNING expires_at`,
      [randomUUID(), hashToken(token), userId, projectId, this.#ttlSec, sessionEpoch, purpose],
    );
    return { token, expiresAt: rows[0]!.expires_at.toISOString() };
  }

  // Lock order: the users row only (FOR SHARE), as an edit-session issue takes it first. A session
  // revocation or a disable in flight holds that row; the redeem waits for it and the UPDATE that
  // follows sees the committed epoch. One that commits after this transaction but before the route's
  // second check (after the key read, sessionsCurrent) is caught there. A revocation still in flight
  // at that check is not waited for: its admin call has not returned yet, so the keys go out before it.
  async redeem(token: string): Promise<RedeemedBuildToken> {
    const tokenHash = hashToken(token);
    return withTx(this.#pool, async (c) => {
      await c.query('SELECT 1 FROM build_tokens bt JOIN users u ON u.id = bt.user_id WHERE bt.token_hash = $1 FOR SHARE OF u', [
        tokenHash,
      ]);
      const { rows } = await c.query<{ user_id: string; project_id: string; session_epoch: number; purpose: string }>(
        `UPDATE build_tokens bt SET used_at = now()
          WHERE bt.token_hash = $1 AND bt.used_at IS NULL AND bt.expires_at > now()
            AND EXISTS (SELECT 1 FROM users u
                         WHERE u.id = bt.user_id AND u.disabled_at IS NULL AND u.session_epoch = bt.session_epoch)
            AND EXISTS (SELECT 1 FROM project_members m WHERE m.project_id = bt.project_id AND m.user_id = bt.user_id)
          RETURNING bt.user_id, bt.project_id, bt.session_epoch, bt.purpose`,
        [tokenHash],
      );
      const redeemed = rows[0];
      if (redeemed) {
        // The CHECK constraint allows only these two. Anything else fails closed, never as a build token.
        if (redeemed.purpose !== 'build' && redeemed.purpose !== 'run') throw new Error('unknown build token purpose');
        return {
          userId: redeemed.user_id,
          projectId: redeemed.project_id,
          sessionEpoch: redeemed.session_epoch,
          purpose: redeemed.purpose,
        };
      }
      throw await this.#rejection(c, tokenHash);
    });
  }

  /** False once the user's sessions were revoked after the token was issued under `sessionEpoch`. */
  async sessionsCurrent(userId: string, sessionEpoch: number): Promise<boolean> {
    const { rowCount } = await this.#pool.query('SELECT 1 FROM users WHERE id = $1 AND session_epoch = $2', [
      userId,
      sessionEpoch,
    ]);
    return rowCount === 1;
  }

  async #rejection(c: pg.PoolClient, tokenHash: Buffer): Promise<BuildTokenError> {
    const { rows } = await c.query<TokenStateRow>(
      `SELECT bt.user_id, bt.project_id, bt.used_at IS NOT NULL AS used, bt.expires_at <= now() AS expired,
              u.disabled_at IS NOT NULL AS disabled, u.session_epoch <> bt.session_epoch AS revoked,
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
    if (state.revoked) return new BuildTokenError('INVALID', 'sessions_revoked', owner);
    if (!state.member) return new BuildTokenError('INVALID', 'not_member', owner);
    return new BuildTokenError('INVALID', 'unavailable', owner);
  }
}
