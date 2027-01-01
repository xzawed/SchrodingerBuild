import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { zeroize } from '@sbuild/crypto';
import type pg from 'pg';
import type { AuditService } from '../audit/audit-service.js';
import type { Config } from '../config.js';
import { withTx } from '../db/pool.js';
import { revokeEditSessions } from '../edit-sessions/edit-session-service.js';
import type { KeyService } from '../keys/key-service.js';
import { normalizeEmail, totpSecretContext, USER_LOCKED_SQL } from '../users/user-service.js';
import type { LockoutService } from './lockout.js';
import { hashPassword, verifyPassword } from './password.js';
import { lockUserSessions } from './session-locks.js';
import type { AccessClaims, TokenService } from './token-service.js';
import { matchTotpStep } from './totp.js';

export type AuthErrorCode =
  | 'INVALID_CREDENTIALS'
  | 'INVALID_TOKEN'
  | 'REFRESH_REUSED'
  | 'USER_DISABLED'
  | 'ACCOUNT_LOCKED';

export class AuthError extends Error {
  readonly code: AuthErrorCode;

  constructor(code: AuthErrorCode) {
    super(code);
    this.name = 'AuthError';
    this.code = code;
  }
}

export interface TokenPair {
  accessToken: string;
  accessExpiresAt: string;
  refreshToken: string;
  refreshExpiresAt: string;
}

export interface RequestMeta {
  ip?: string;
  client?: string;
}

export interface RevokedSessions {
  revoked: number;
  editSessionsRevoked: number;
}

type Role = AccessClaims['role'];

interface LoginUserRow {
  id: string;
  email: string;
  password_hash: string | null;
  totp_secret_enc: Buffer | null;
  role: Role;
  disabled_at: Date | null;
  locked: boolean;
}

type LoginOutcome =
  | { kind: 'ok'; sessionEpoch: number; refreshToken: string; expiresAt: Date }
  | { kind: 'denied'; reason: 'disabled' | 'locked' | 'credential_changed' | 'totp_replay'; code?: AuthErrorCode };

type RefreshOutcome =
  | { kind: 'ok'; userId: string; role: Role; sessionEpoch: number; refreshToken: string; expiresAt: Date }
  | { kind: 'denied'; code: AuthErrorCode; userId?: string; reason: string };

const REFRESH_TOKEN_BYTES = 32;

let dummyHash: Promise<string> | undefined;

// Verifying against a fixed hash keeps unknown-email logins about as slow as wrong-password ones.
function getDummyHash(): Promise<string> {
  dummyHash ??= hashPassword(randomBytes(32).toString('base64'));
  return dummyHash;
}

function hashRefreshToken(token: string): Buffer {
  return createHash('sha256').update(token, 'utf8').digest();
}

async function lockFamily(c: pg.PoolClient, familyId: string): Promise<void> {
  await c.query(`SELECT pg_advisory_xact_lock(hashtextextended('refresh-family:' || $1, 0))`, [familyId]);
}

export class AuthService {
  readonly #pool: pg.Pool;
  readonly #keys: KeyService;
  readonly #tokens: TokenService;
  readonly #audit: AuditService;
  readonly #lockout: LockoutService;
  readonly #refreshTtlSec: number;

  constructor(
    pool: pg.Pool,
    keys: KeyService,
    tokens: TokenService,
    audit: AuditService,
    lockout: LockoutService,
    cfg: Pick<Config, 'refreshTokenTtlSec'>,
  ) {
    this.#pool = pool;
    this.#keys = keys;
    this.#tokens = tokens;
    this.#audit = audit;
    this.#lockout = lockout;
    this.#refreshTtlSec = cfg.refreshTokenTtlSec;
  }

  // Order: unknown → disabled → locked → pending → password → OTP. Every denial verifies a password
  // hash (the dummy one where there is none to check) so all paths take about the same time.
  async login(input: { email: string; password: string; totp: string }, meta: RequestMeta): Promise<TokenPair> {
    const email = normalizeEmail(input.email);
    const deny = async (reason: string, userId?: string, code: AuthErrorCode = 'INVALID_CREDENTIALS'): Promise<never> => {
      await this.#audit.record({
        userId,
        action: 'login',
        result: 'denied',
        ip: meta.ip,
        client: meta.client,
        detail: { reason },
      });
      throw new AuthError(code);
    };

    const { rows } = await this.#pool.query<LoginUserRow>(
      `SELECT id, email, password_hash, totp_secret_enc, role, disabled_at, ${USER_LOCKED_SQL} AS locked
         FROM users WHERE email = $1`,
      [email],
    );
    const user = rows[0];
    if (!user) {
      await verifyPassword(input.password, await getDummyHash());
      return deny('unknown_email');
    }
    if (user.disabled_at) {
      const passwordOk = await verifyPassword(input.password, user.password_hash ?? (await getDummyHash()));
      return deny(passwordOk || user.password_hash === null ? 'disabled' : 'bad_password', user.id);
    }
    if (user.locked) {
      await verifyPassword(input.password, await getDummyHash());
      await this.#lockout.onLockedAttempt(user.id, user.email);
      return deny('locked', user.id, 'ACCOUNT_LOCKED');
    }
    if (user.password_hash === null || user.totp_secret_enc === null) {
      await verifyPassword(input.password, await getDummyHash());
      return deny('credential_pending', user.id);
    }
    if (!(await verifyPassword(input.password, user.password_hash))) {
      await this.#lockout.recordFailure(user.id, user.password_hash, 'password', meta);
      return deny('bad_password', user.id);
    }

    const secret = this.#keys.openSecret(totpSecretContext(user.id), user.totp_secret_enc);
    let step: number | null;
    try {
      step = matchTotpStep(secret.toString('utf8'), input.totp);
    } finally {
      zeroize(secret);
    }
    if (step === null) {
      await this.#lockout.recordFailure(user.id, user.password_hash, 'totp', meta);
      return deny('bad_totp', user.id);
    }

    const outcome = await withTx(this.#pool, async (c): Promise<LoginOutcome> => {
      // A login can lose a race with a disable, a lock, or a reset that replaced the credentials it
      // verified (the session revocation may already have run); the re-read under the row lock the
      // UPDATE just waited on says which.
      const consumed = await c.query<{ session_epoch: number }>(
        `UPDATE users
            SET totp_last_step = $2, failed_password_count = 0, failed_totp_count = 0,
                locked_at = NULL, unlock_until = NULL
          WHERE id = $1 AND totp_last_step < $2 AND disabled_at IS NULL AND NOT (${USER_LOCKED_SQL})
            AND password_hash = $3 AND totp_secret_enc = $4
          RETURNING session_epoch`,
        [user.id, step, user.password_hash, user.totp_secret_enc],
      );
      const consumedRow = consumed.rows[0];
      if (!consumedRow) {
        const { rows: current } = await c.query<{ disabled: boolean; locked: boolean; same: boolean }>(
          `SELECT disabled_at IS NOT NULL AS disabled, ${USER_LOCKED_SQL} AS locked,
                  (password_hash IS NOT DISTINCT FROM $2 AND totp_secret_enc IS NOT DISTINCT FROM $3) AS same
             FROM users WHERE id = $1`,
          [user.id, user.password_hash, user.totp_secret_enc],
        );
        const row = current[0];
        if (!row || row.disabled) return { kind: 'denied', reason: 'disabled' };
        if (row.locked) return { kind: 'denied', reason: 'locked', code: 'ACCOUNT_LOCKED' };
        if (!row.same) return { kind: 'denied', reason: 'credential_changed' };
        return { kind: 'denied', reason: 'totp_replay' };
      }
      const issued = await this.#insertRefreshToken(c, user.id, randomUUID(), { ttlSec: this.#refreshTtlSec });
      await this.#audit.record(
        { userId: user.id, action: 'login', result: 'ok', ip: meta.ip, client: meta.client },
        c,
      );
      return { kind: 'ok', sessionEpoch: consumedRow.session_epoch, ...issued };
    });
    if (outcome.kind === 'denied') return deny(outcome.reason, user.id, outcome.code);

    return this.#pair(
      user.id,
      user.role,
      outcome.sessionEpoch,
      outcome.refreshToken,
      outcome.expiresAt,
      Math.floor(Date.now() / 1000),
    );
  }

  async refresh(refreshToken: string, meta: RequestMeta): Promise<TokenPair> {
    const tokenHash = hashRefreshToken(refreshToken);
    const outcome = await withTx(this.#pool, async (c): Promise<RefreshOutcome> => {
      const result = await this.#rotate(c, tokenHash);
      await this.#audit.record(
        {
          userId: result.userId,
          action: 'refresh',
          ip: meta.ip,
          client: meta.client,
          ...(result.kind === 'ok' ? { result: 'ok' } : { result: 'denied', detail: { reason: result.reason } }),
        },
        c,
      );
      return result;
    });
    if (outcome.kind === 'denied') throw new AuthError(outcome.code);
    return this.#pair(outcome.userId, outcome.role, outcome.sessionEpoch, outcome.refreshToken, outcome.expiresAt);
  }

  async logout(refreshToken: string, meta: RequestMeta): Promise<void> {
    await withTx(this.#pool, async (c) => {
      const { rows } = await c.query<{ user_id: string; family_id: string }>(
        'SELECT user_id, family_id FROM refresh_tokens WHERE token_hash = $1',
        [hashRefreshToken(refreshToken)],
      );
      const token = rows[0];
      if (!token) return;
      await lockFamily(c, token.family_id);
      await c.query('UPDATE refresh_tokens SET revoked_at = now() WHERE family_id = $1 AND revoked_at IS NULL', [
        token.family_id,
      ]);
      await this.#audit.record(
        { userId: token.user_id, action: 'logout', result: 'ok', ip: meta.ip, client: meta.client },
        c,
      );
    });
  }

  // `revoked` counts live refresh tokens. Lock order: the users row, then the user's sessions lock.
  // The epoch bump ends every access token already issued (authenticate compares it), and an
  // edit-session issue waiting on the row (FOR SHARE) re-reads the new epoch and refuses.
  async revokeAllSessions(userId: string, client?: pg.PoolClient): Promise<RevokedSessions> {
    const run = async (c: pg.PoolClient): Promise<RevokedSessions> => {
      await c.query('UPDATE users SET session_epoch = session_epoch + 1 WHERE id = $1', [userId]);
      await lockUserSessions(c, userId);
      const { rows } = await c.query<{ live: boolean }>(
        `UPDATE refresh_tokens SET revoked_at = now()
          WHERE user_id = $1 AND revoked_at IS NULL
          RETURNING (used_at IS NULL AND expires_at > now()) AS live`,
        [userId],
      );
      const editSessionsRevoked = await revokeEditSessions(c, userId, { reason: 'sessions_revoked' });
      return { revoked: rows.filter((r) => r.live).length, editSessionsRevoked };
    };
    return client ? run(client) : withTx(this.#pool, run);
  }

  async authenticate(accessToken: string): Promise<AccessClaims> {
    const claims = await this.#tokens.verify(accessToken);
    const { rows } = await this.#pool.query<{ role: Role; disabled_at: Date | null; session_epoch: number }>(
      'SELECT role, disabled_at, session_epoch FROM users WHERE id = $1',
      [claims.userId],
    );
    const user = rows[0];
    if (!user) throw new AuthError('INVALID_TOKEN');
    if (user.disabled_at) throw new AuthError('USER_DISABLED');
    if (user.session_epoch !== claims.sessionEpoch) throw new AuthError('INVALID_TOKEN');
    return {
      userId: claims.userId,
      role: user.role,
      sessionEpoch: user.session_epoch,
      ...(claims.loginAt !== undefined && { loginAt: claims.loginAt }),
    };
  }

  async #rotate(c: pg.PoolClient, tokenHash: Buffer): Promise<RefreshOutcome> {
    const { rows: owner } = await c.query<{ user_id: string; family_id: string }>(
      'SELECT user_id, family_id FROM refresh_tokens WHERE token_hash = $1',
      [tokenHash],
    );
    if (!owner[0]) return { kind: 'denied', code: 'INVALID_TOKEN', reason: 'invalid' };
    await lockUserSessions(c, owner[0].user_id);
    await lockFamily(c, owner[0].family_id);

    // The users row is read, not locked: a revocation holds that row while it waits for the
    // sessions lock taken above. The epoch read here may be the one that revocation is replacing;
    // the revocation then revokes the token inserted below as well, and the access token fails.
    const { rows } = await c.query<{ id: string; user_id: string; family_id: string; role: Role; session_epoch: number }>(
      `UPDATE refresh_tokens rt SET used_at = now()
         FROM users u
        WHERE rt.token_hash = $1 AND u.id = rt.user_id AND u.disabled_at IS NULL
          AND rt.used_at IS NULL AND rt.revoked_at IS NULL AND rt.expires_at > now()
        RETURNING rt.id, rt.user_id, rt.family_id, u.role, u.session_epoch`,
      [tokenHash],
    );
    const current = rows[0];
    if (current) {
      const issued = await this.#insertRefreshToken(c, current.user_id, current.family_id, {
        inheritFrom: current.id,
      });
      return { kind: 'ok', userId: current.user_id, role: current.role, sessionEpoch: current.session_epoch, ...issued };
    }

    const { rows: found } = await c.query<{ user_id: string; family_id: string; used_at: Date | null; disabled_at: Date | null }>(
      `SELECT rt.user_id, rt.family_id, rt.used_at, u.disabled_at
         FROM refresh_tokens rt JOIN users u ON u.id = rt.user_id
        WHERE rt.token_hash = $1`,
      [tokenHash],
    );
    const token = found[0];
    if (!token) return { kind: 'denied', code: 'INVALID_TOKEN', userId: owner[0].user_id, reason: 'invalid' };
    if (token.used_at) {
      // Also marking unused members as used makes any later presentation of them report
      // REFRESH_REUSED; a logout revocation leaves used_at NULL and reports INVALID_TOKEN.
      await c.query(
        `UPDATE refresh_tokens SET revoked_at = coalesce(revoked_at, now()), used_at = coalesce(used_at, now())
          WHERE family_id = $1`,
        [token.family_id],
      );
      return { kind: 'denied', code: 'REFRESH_REUSED', userId: token.user_id, reason: 'reused' };
    }
    if (token.disabled_at) return { kind: 'denied', code: 'USER_DISABLED', userId: token.user_id, reason: 'disabled' };
    return { kind: 'denied', code: 'INVALID_TOKEN', userId: token.user_id, reason: 'invalid' };
  }

  async #insertRefreshToken(
    c: pg.PoolClient,
    userId: string,
    familyId: string,
    expiry: { ttlSec: number } | { inheritFrom: string },
  ): Promise<{ refreshToken: string; expiresAt: Date }> {
    const refreshToken = randomBytes(REFRESH_TOKEN_BYTES).toString('base64url');
    const params = [randomUUID(), userId, familyId, hashRefreshToken(refreshToken)];
    const { rows } = await c.query<{ expires_at: Date }>(
      'ttlSec' in expiry
        ? `INSERT INTO refresh_tokens (id, user_id, family_id, token_hash, expires_at)
           VALUES ($1, $2, $3, $4, now() + make_interval(secs => $5))
           RETURNING expires_at`
        : `INSERT INTO refresh_tokens (id, user_id, family_id, token_hash, expires_at)
           SELECT $1, $2, $3, $4, expires_at FROM refresh_tokens WHERE id = $5
           RETURNING expires_at`,
      [...params, 'ttlSec' in expiry ? expiry.ttlSec : expiry.inheritFrom],
    );
    return { refreshToken, expiresAt: rows[0]!.expires_at };
  }

  // Only a password + OTP login sets loginAt; a refreshed access token must not carry it.
  async #pair(
    userId: string,
    role: Role,
    sessionEpoch: number,
    refreshToken: string,
    refreshExpiresAt: Date,
    loginAt?: number,
  ): Promise<TokenPair> {
    const access = await this.#tokens.issue({ userId, role, sessionEpoch, ...(loginAt !== undefined && { loginAt }) });
    return {
      accessToken: access.token,
      accessExpiresAt: access.expiresAt.toISOString(),
      refreshToken,
      refreshExpiresAt: refreshExpiresAt.toISOString(),
    };
  }
}
