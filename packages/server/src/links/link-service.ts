import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { zeroize } from '@sbuild/crypto';
import type pg from 'pg';
import type { AuditService } from '../audit/audit-service.js';
import type { Config } from '../config.js';
import { withTx } from '../db/pool.js';
import type { KeyService } from '../keys/key-service.js';
import type { AuditActor } from '../projects/project-service.js';

export type LinkPurpose = 'invite' | 'totp_reset' | 'password_reset' | 'unlock';

export interface IssuedLink {
  url: string;
  expiresAt: Date;
}

export interface ActiveLink {
  id: string;
  userId: string;
  email: string;
  purpose: LinkPurpose;
  attempts: number;
  expiresAt: Date;
  hasPendingTotp: boolean;
  emailCodeSentAt: Date | null;
}

export const MAX_LINK_ATTEMPTS = 5;
export const STEP_TOKEN_TTL_MIN = 30;

export const pendingTotpContext = (linkId: string): string => `totp-pending:${linkId}`;

export class LinkNotActiveError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'LinkNotActiveError';
  }
}

const TOKEN_BYTES = 32;

const ACTIVE = 'used_at IS NULL AND invalidated_at IS NULL AND expires_at > now()';
// A link that can never succeed again keeps no pending secret or step token.
const CLEAR_SECRETS = 'pending_totp_secret_enc = NULL, step_token_hash = NULL, step_expires_at = NULL';

const hashToken = (token: string): Buffer => createHash('sha256').update(token, 'utf8').digest();
const newToken = (): string => randomBytes(TOKEN_BYTES).toString('base64url');

interface ActiveRow {
  id: string;
  user_id: string;
  email: string;
  purpose: LinkPurpose;
  attempts: number;
  expires_at: Date;
  has_pending_totp: boolean;
  email_code_sent_at: Date | null;
}

// Lock order: the users row before any account_links row, and account_links rows in id order.
// recordFailure runs in its own transaction, so call it only outside a transaction that has
// already written the same link row; otherwise it waits on that transaction forever.
export class LinkService {
  readonly #pool: pg.Pool;
  readonly #keys: KeyService;
  readonly #audit: AuditService;
  readonly #cfg: Pick<Config, 'publicBaseUrl' | 'linkTtlHours' | 'unlockLinkTtlMin'>;

  constructor(
    pool: pg.Pool,
    keys: KeyService,
    audit: AuditService,
    cfg: Pick<Config, 'publicBaseUrl' | 'linkTtlHours' | 'unlockLinkTtlMin'>,
  ) {
    this.#pool = pool;
    this.#keys = keys;
    this.#audit = audit;
    this.#cfg = cfg;
  }

  async issue(
    c: pg.PoolClient,
    userId: string,
    purpose: LinkPurpose,
    actor: AuditActor & { userId?: string },
  ): Promise<IssuedLink> {
    // Serializes issuers for this user so a concurrent issue cannot leave two unused links.
    await c.query('SELECT 1 FROM users WHERE id = $1 FOR NO KEY UPDATE', [userId]);
    await this.#invalidate(c, userId, 'superseded', [purpose], actor);

    const token = newToken();
    const ttlMin = purpose === 'unlock' ? this.#cfg.unlockLinkTtlMin : this.#cfg.linkTtlHours * 60;
    const { rows } = await c.query<{ expires_at: Date }>(
      `INSERT INTO account_links (id, user_id, purpose, token_hash, expires_at, created_by)
       VALUES ($1, $2, $3, $4, now() + make_interval(mins => $5), $6)
       RETURNING expires_at`,
      [randomUUID(), userId, purpose, hashToken(token), ttlMin, actor.userId ?? null],
    );
    await this.#audit.record(
      { ...actor, action: 'link.issue', result: 'ok', detail: { purpose, targetUserId: userId } },
      c,
    );
    return { url: `${this.#cfg.publicBaseUrl}/links/${token}`, expiresAt: rows[0]!.expires_at };
  }

  async findActive(token: string): Promise<ActiveLink | undefined> {
    const { rows } = await this.#pool.query<ActiveRow>(
      `SELECT l.id, l.user_id, u.email, l.purpose, l.attempts, l.expires_at,
              l.pending_totp_secret_enc IS NOT NULL AS has_pending_totp, l.email_code_sent_at
         FROM account_links l JOIN users u ON u.id = l.user_id
        WHERE l.token_hash = $1 AND u.disabled_at IS NULL
          AND l.used_at IS NULL AND l.invalidated_at IS NULL AND l.expires_at > now()`,
      [hashToken(token)],
    );
    const r = rows[0];
    if (!r) return undefined;
    return {
      id: r.id,
      userId: r.user_id,
      email: r.email,
      purpose: r.purpose,
      attempts: r.attempts,
      expiresAt: r.expires_at,
      hasPendingTotp: r.has_pending_totp,
      emailCodeSentAt: r.email_code_sent_at,
    };
  }

  async recordFailure(linkId: string, step: string): Promise<{ invalidated: boolean; remaining: number }> {
    return withTx(this.#pool, async (c) => {
      const { rows } = await c.query<{ user_id: string; purpose: LinkPurpose; attempts: number }>(
        `UPDATE account_links
            SET attempts = attempts + 1,
                invalidated_at = CASE WHEN attempts + 1 >= $2 THEN now() END,
                pending_totp_secret_enc = CASE WHEN attempts + 1 >= $2 THEN NULL ELSE pending_totp_secret_enc END,
                step_token_hash = CASE WHEN attempts + 1 >= $2 THEN NULL ELSE step_token_hash END,
                step_expires_at = CASE WHEN attempts + 1 >= $2 THEN NULL ELSE step_expires_at END
          WHERE id = $1 AND ${ACTIVE}
          RETURNING user_id, purpose, attempts`,
        [linkId, MAX_LINK_ATTEMPTS],
      );
      const row =
        rows[0] ??
        (
          await c.query<{ user_id: string; purpose: LinkPurpose }>(
            'SELECT user_id, purpose FROM account_links WHERE id = $1',
            [linkId],
          )
        ).rows[0];
      if (!row) throw new LinkNotActiveError(`no link ${linkId}`);
      await this.#audit.record(
        { userId: row.user_id, action: 'link.verify', result: 'denied', detail: { purpose: row.purpose, step } },
        c,
      );
      const attempts = rows[0]?.attempts;
      if (attempts === undefined) return { invalidated: true, remaining: 0 };
      const invalidated = attempts >= MAX_LINK_ATTEMPTS;
      if (invalidated) {
        await this.#audit.record(
          {
            userId: row.user_id,
            action: 'link.invalidate',
            result: 'ok',
            detail: { purpose: row.purpose, reason: 'attempts', targetUserId: row.user_id },
          },
          c,
        );
      }
      return { invalidated, remaining: MAX_LINK_ATTEMPTS - attempts };
    });
  }

  async beginStep(c: pg.PoolClient, linkId: string, step: string): Promise<string> {
    const stepToken = newToken();
    const { rows } = await c.query<{ user_id: string; purpose: LinkPurpose }>(
      `UPDATE account_links
          SET step_token_hash = $2, step_expires_at = now() + make_interval(mins => $3)
        WHERE id = $1 AND ${ACTIVE}
        RETURNING user_id, purpose`,
      [linkId, hashToken(stepToken), STEP_TOKEN_TTL_MIN],
    );
    const row = rows[0];
    if (!row) throw new LinkNotActiveError(`link ${linkId} is not active`);
    await this.#audit.record(
      { userId: row.user_id, action: 'link.verify', result: 'ok', detail: { purpose: row.purpose, step } },
      c,
    );
    return stepToken;
  }

  async checkStep(c: pg.PoolClient, linkId: string, stepToken: string): Promise<boolean> {
    const { rows } = await c.query<{ step_token_hash: Buffer }>(
      `SELECT step_token_hash FROM account_links
        WHERE id = $1 AND ${ACTIVE} AND step_token_hash IS NOT NULL AND step_expires_at > now()`,
      [linkId],
    );
    const stored = rows[0]?.step_token_hash;
    if (!stored) return false;
    const presented = hashToken(stepToken);
    return stored.length === presented.length && timingSafeEqual(stored, presented);
  }

  async setPendingTotp(c: pg.PoolClient, linkId: string, secret: string): Promise<void> {
    const plaintext = Buffer.from(secret, 'utf8');
    let sealed: Buffer;
    try {
      sealed = this.#keys.sealSecret(pendingTotpContext(linkId), plaintext);
    } finally {
      zeroize(plaintext);
    }
    const { rowCount } = await c.query(
      `UPDATE account_links SET pending_totp_secret_enc = $2 WHERE id = $1 AND ${ACTIVE}`,
      [linkId, sealed],
    );
    if (rowCount === 0) throw new LinkNotActiveError(`link ${linkId} is not active`);
  }

  async openPendingTotp(c: pg.PoolClient, linkId: string): Promise<string | undefined> {
    const { rows } = await c.query<{ pending_totp_secret_enc: Buffer | null }>(
      `SELECT pending_totp_secret_enc FROM account_links WHERE id = $1 AND ${ACTIVE}`,
      [linkId],
    );
    const sealed = rows[0]?.pending_totp_secret_enc;
    if (!sealed) return undefined;
    const plaintext = this.#keys.openSecret(pendingTotpContext(linkId), sealed);
    try {
      return plaintext.toString('utf8');
    } finally {
      zeroize(plaintext);
    }
  }

  async consume(c: pg.PoolClient, linkId: string): Promise<boolean> {
    const { rows } = await c.query<{ user_id: string; purpose: LinkPurpose }>(
      `UPDATE account_links SET used_at = now(), ${CLEAR_SECRETS}
        WHERE id = $1 AND ${ACTIVE}
        RETURNING user_id, purpose`,
      [linkId],
    );
    const row = rows[0];
    if (!row) return false;
    await this.#audit.record(
      { userId: row.user_id, action: 'link.use', result: 'ok', detail: { purpose: row.purpose } },
      c,
    );
    return true;
  }

  async invalidateForUser(
    c: pg.PoolClient,
    userId: string,
    reason: 'disabled' | 'superseded',
    purposes?: LinkPurpose[],
  ): Promise<number> {
    return this.#invalidate(c, userId, reason, purposes, {});
  }

  // Run at startup: otherwise a dropped ROOT_KEY_PREVIOUS only surfaces as a failed re-enrolment.
  async verifySealedSecrets(): Promise<void> {
    const { rows } = await this.#pool.query<{ pending_totp_secret_enc: Buffer }>(
      'SELECT pending_totp_secret_enc FROM account_links WHERE pending_totp_secret_enc IS NOT NULL',
    );
    this.#keys.assertSealedRootKeysKnown(rows.map((r) => r.pending_totp_secret_enc));
  }

  // The row locks make a concurrent setPendingTotp either finish before the read or wait for
  // this transaction, so a resealed old value never overwrites a newer pending secret.
  async resealSecrets(): Promise<number> {
    return withTx(this.#pool, async (c) => {
      const { rows } = await c.query<{ id: string; pending_totp_secret_enc: Buffer }>(
        `SELECT id, pending_totp_secret_enc FROM account_links
          WHERE pending_totp_secret_enc IS NOT NULL ORDER BY id FOR NO KEY UPDATE`,
      );
      let resealed = 0;
      for (const row of rows) {
        const sealed = this.#keys.resealSecret(pendingTotpContext(row.id), row.pending_totp_secret_enc);
        if (!sealed) continue;
        await c.query('UPDATE account_links SET pending_totp_secret_enc = $2 WHERE id = $1', [row.id, sealed]);
        resealed++;
      }
      return resealed;
    });
  }

  async #invalidate(
    c: pg.PoolClient,
    userId: string,
    reason: 'disabled' | 'superseded',
    purposes: LinkPurpose[] | undefined,
    actor: AuditActor,
  ): Promise<number> {
    const { rows } = await c.query<{ purpose: LinkPurpose }>(
      `UPDATE account_links SET invalidated_at = now(), ${CLEAR_SECRETS}
        WHERE id IN (
          SELECT id FROM account_links
           WHERE user_id = $1 AND used_at IS NULL AND invalidated_at IS NULL
             AND ($2::text[] IS NULL OR purpose = ANY($2))
           ORDER BY id FOR NO KEY UPDATE)
        RETURNING purpose`,
      [userId, purposes ?? null],
    );
    for (const row of rows) {
      await this.#audit.record(
        {
          ...actor,
          action: 'link.invalidate',
          result: 'ok',
          detail: { purpose: row.purpose, reason, targetUserId: userId },
        },
        c,
      );
    }
    return rows.length;
  }
}
