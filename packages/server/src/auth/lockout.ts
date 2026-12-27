import type pg from 'pg';
import type { AuditService } from '../audit/audit-service.js';
import type { Config } from '../config.js';
import { withTx } from '../db/pool.js';
import type { LinkService } from '../links/link-service.js';
import type { MailDispatcher } from '../mail/dispatcher.js';
import { unlockMail } from '../mail/templates.js';
import type { AuditActor } from '../projects/project-service.js';
import { USER_LOCKED_SQL as LOCKED, UserDisabledError, UserNotFoundError } from '../users/user-service.js';
import type { RequestMeta } from './auth-service.js';

export const UNLOCK_MAIL_INTERVAL_MIN = 15;

const NOT_LOCKED = `NOT (${LOCKED})`;

const COUNTER = { password: 'failed_password_count', totp: 'failed_totp_count' } as const;

interface PendingMail {
  to: string;
  url: string;
  userId: string;
}

// Only the users row is locked here (no advisory locks). links.issue locks the same row again and
// then account_links rows, which keeps LinkService's order: users row before account_links rows.
export class LockoutService {
  readonly #pool: pg.Pool;
  readonly #links: LinkService;
  readonly #mail: MailDispatcher;
  readonly #audit: AuditService;
  readonly #cfg: Pick<Config, 'lockTotpThreshold' | 'lockPasswordThreshold' | 'unlockWindowMin'>;

  constructor(
    pool: pg.Pool,
    links: LinkService,
    mail: MailDispatcher,
    audit: AuditService,
    cfg: Pick<Config, 'lockTotpThreshold' | 'lockPasswordThreshold' | 'unlockWindowMin'>,
  ) {
    this.#pool = pool;
    this.#links = links;
    this.#mail = mail;
    this.#audit = audit;
    this.#cfg = cfg;
  }

  async recordFailure(userId: string, kind: 'password' | 'totp', meta: RequestMeta): Promise<void> {
    const counter = COUNTER[kind];
    const threshold = kind === 'totp' ? this.#cfg.lockTotpThreshold : this.#cfg.lockPasswordThreshold;
    const pending = await withTx(this.#pool, async (c) => {
      // `cur` row-locks and reads the latest version, so `in_window` is the state this increment
      // applied to. A closed lock is skipped: it cannot lock again, so concurrent failures lock once.
      // A reset that committed after the login read the row leaves a pending account: not counted.
      const { rows } = await c.query<{ email: string; failed_count: number; reached: boolean; in_window: boolean }>(
        `WITH cur AS (
           SELECT id, locked_at IS NOT NULL AS in_window FROM users
            WHERE id = $1 AND disabled_at IS NULL AND ${NOT_LOCKED}
              AND password_hash IS NOT NULL AND totp_secret_enc IS NOT NULL
            FOR NO KEY UPDATE
         )
         UPDATE users u
            SET ${counter} = u.${counter} + 1,
                locked_at = CASE WHEN u.${counter} + 1 >= $2 THEN coalesce(u.locked_at, now()) ELSE u.locked_at END,
                unlock_until = CASE WHEN u.${counter} + 1 >= $2 THEN NULL ELSE u.unlock_until END
           FROM cur
          WHERE u.id = cur.id
          RETURNING u.email, u.${counter} AS failed_count, u.${counter} >= $2 AS reached, cur.in_window`,
        [userId, threshold],
      );
      const row = rows[0];
      if (!row?.reached) return undefined;
      await this.#audit.record(
        row.in_window
          ? { userId, action: 'account.relock', result: 'ok', ip: meta.ip, client: meta.client, detail: { reason: 'failures' } }
          : {
              userId,
              action: 'account.lock',
              result: 'ok',
              ip: meta.ip,
              client: meta.client,
              detail: { kind, failedCount: row.failed_count },
            },
        c,
      );
      return this.#claimUnlockMail(c, userId, row.email);
    });
    this.#send(pending);
  }

  async onLockedAttempt(userId: string, email: string): Promise<void> {
    this.#send(await withTx(this.#pool, (c) => this.#claimUnlockMail(c, userId, email)));
  }

  async openWindow(c: pg.PoolClient, userId: string, meta: RequestMeta = {}): Promise<boolean> {
    const { rowCount } = await c.query(
      `UPDATE users
          SET unlock_until = now() + make_interval(mins => $2), failed_password_count = 0, failed_totp_count = 0
        WHERE id = $1 AND ${LOCKED}`,
      [userId, this.#cfg.unlockWindowMin],
    );
    if (rowCount === 0) return false;
    await this.#audit.record({ ...meta, userId, action: 'account.unlock', result: 'ok', detail: { via: 'email' } }, c);
    return true;
  }

  // Resets lock, window and counters whether or not the account is locked (spec §7); returns
  // whether it was locked. Unused unlock links die with the lock (users row first, then links).
  async unlock(c: pg.PoolClient, userId: string, via: 'admin', actor: AuditActor & { userId: string }): Promise<boolean> {
    const { rows } = await c.query<{ was_locked: boolean }>(
      `WITH cur AS (
         SELECT id, locked_at IS NOT NULL AS was_locked FROM users
          WHERE id = $1 AND disabled_at IS NULL
          FOR NO KEY UPDATE
       )
       UPDATE users u
          SET locked_at = NULL, unlock_until = NULL, failed_password_count = 0, failed_totp_count = 0
         FROM cur
        WHERE u.id = cur.id
        RETURNING cur.was_locked`,
      [userId],
    );
    if (!rows[0]) {
      const { rowCount } = await c.query('SELECT 1 FROM users WHERE id = $1', [userId]);
      if (rowCount === 0) throw new UserNotFoundError(`no user ${userId}`);
      throw new UserDisabledError(`user ${userId} is disabled`);
    }
    await this.#links.invalidateForUser(c, userId, 'superseded', ['unlock'], actor);
    await this.#audit.record(
      { ...actor, action: 'account.unlock', result: 'ok', detail: { via, targetUserId: userId } },
      c,
    );
    return rows[0].was_locked;
  }

  async sweepExpiredWindows(): Promise<number> {
    return withTx(this.#pool, async (c) => {
      const { rows } = await c.query<{ id: string }>(
        `UPDATE users SET unlock_until = NULL
          WHERE id IN (
            SELECT id FROM users
             WHERE locked_at IS NOT NULL AND unlock_until <= now()
             ORDER BY id FOR NO KEY UPDATE)
            AND locked_at IS NOT NULL AND unlock_until <= now()
          RETURNING id`,
      );
      for (const { id } of rows) {
        await this.#audit.record(
          { userId: id, action: 'account.relock', result: 'ok', detail: { reason: 'window_expired' } },
          c,
        );
      }
      return rows.length;
    });
  }

  // Claims the per-account mail slot and issues the link in the caller's transaction; the mail
  // itself goes out only after that transaction commits (#send).
  async #claimUnlockMail(c: pg.PoolClient, userId: string, to: string): Promise<PendingMail | undefined> {
    const { rowCount } = await c.query(
      `UPDATE users SET last_unlock_mail_at = now()
        WHERE id = $1 AND disabled_at IS NULL AND ${LOCKED}
          AND (last_unlock_mail_at IS NULL OR last_unlock_mail_at <= now() - make_interval(mins => $2))`,
      [userId, UNLOCK_MAIL_INTERVAL_MIN],
    );
    if (rowCount === 0) return undefined;
    const { url } = await this.#links.issue(c, userId, 'unlock', {});
    return { to, url, userId };
  }

  #send(pending: PendingMail | undefined): void {
    if (!pending) return;
    this.#mail.dispatch(unlockMail(pending.to, pending.url, this.#cfg.unlockWindowMin), {
      purpose: 'unlock',
      userId: pending.userId,
    });
  }
}
